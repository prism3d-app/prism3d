//! Only the requesting tab can finish. Neither the poll response nor a
//! registration challenge substitutes for current approval in this transaction.

use chrono::Utc;
use prism3d_host_db::Transaction;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;
use webauthn_rs::prelude::{Passkey, PasskeyRegistration, RegisterPublicKeyCredential};

use super::{Error, Pairing, Purpose, Requester, Session, State, limits, store};
use crate::browser_sessions::{Issued, Mode, Proof};
use crate::cookie::{Way, open_brief, seal_brief};
use crate::sign_in::{passkey_store, registration_options, relying_party, session};

// A distinct sealed shape from the device-code and invitation ceremonies.
#[derive(Serialize, Deserialize)]
struct Registration {
    pairing: Vec<u8>,
    profile: Uuid,
    registration: PasskeyRegistration,
}

pub(super) struct Enrollment {
    profile: Uuid,
    passkey: Passkey,
}

struct Approval {
    session: Session,
    key: Uuid,
}

impl Pairing<'_> {
    async fn approved(
        &self,
        tx: &mut Transaction<'_>,
        requester: &Requester,
        id: Uuid,
        purpose: Purpose,
    ) -> Result<Approval, Error> {
        let (State::Approved, Some(session), Some(key)) =
            store::status(tx, self, requester, id, purpose).await?
        else {
            return Err(Error::Unavailable);
        };
        let session = self.hold_approver(tx, (session, key)).await?;
        Ok(Approval { session, key })
    }

    pub(super) async fn options(&self, requester: &Requester, id: Uuid) -> Result<Value, Error> {
        let mut tx = self.signed_out().await?;
        let approval = self
            .approved(&mut tx, requester, id, Purpose::Passkey)
            .await?;
        if !limits::poll(&mut tx, id).await? {
            return Err(Error::Limited);
        }
        let profile = approval.session.profile_id;
        let keys = passkey_store::read_credential_ids((&mut tx).into(), profile).await?;
        let party = relying_party(self.host).ok_or(Error::FreshProof)?;
        let Ok((mut options, registration)) =
            registration_options(&party, profile, "Workshop passkey", Some(keys))
        else {
            return Err(Error::FreshProof);
        };
        let ceremony = Registration {
            pairing: requester.binding(id, Purpose::Passkey),
            profile,
            registration,
        };
        options["ceremony"] = json!(seal_brief(&self.host.session_key, ceremony));
        tx.commit().await?;
        Ok(options)
    }

    pub(super) fn verify(
        &self,
        requester: &Requester,
        id: Uuid,
        sealed: &str,
        credential: &RegisterPublicKeyCredential,
    ) -> Result<Enrollment, Error> {
        let ceremony: Registration =
            open_brief(&self.host.session_key, sealed).ok_or(Error::FreshProof)?;
        if ceremony.pairing != requester.binding(id, Purpose::Passkey) {
            return Err(Error::FreshProof);
        }
        let party = relying_party(self.host).ok_or(Error::FreshProof)?;
        let Ok(passkey) = party.finish_passkey_registration(credential, &ceremony.registration)
        else {
            return Err(Error::FreshProof);
        };
        Ok(Enrollment {
            profile: ceremony.profile,
            passkey,
        })
    }

    pub(super) async fn complete(
        &self,
        requester: &Requester,
        id: Uuid,
        enrollment: Option<Enrollment>,
    ) -> Result<Issued, Error> {
        let purpose = if enrollment.is_some() {
            Purpose::Passkey
        } else {
            Purpose::Session
        };
        let mut tx = self.signed_out().await?;
        let Approval {
            session: owner,
            key,
        } = self.approved(&mut tx, requester, id, purpose).await?;
        let deadline =
            store::consume(&mut tx, self, requester, id, purpose, (owner.id, key)).await?;
        let issued = match enrollment {
            None => {
                let proof = Proof {
                    installation_id: self.installation,
                    profile_id: owner.profile_id,
                    access_version: owner.version,
                    way: Way::Passkey(key),
                    direct_proof_at: None,
                };
                session::issue_browser(self.headers, &mut tx, proof, Mode::Shared, Utc::now())
                    .await?
            }
            Some(new) => {
                if new.profile != owner.profile_id {
                    return Err(Error::FreshProof);
                }
                let key =
                    match passkey_store::add(&mut tx, owner.profile_id, &new.passkey, "Passkey")
                        .await
                    {
                        Err(sqlx::Error::Database(error)) if error.is_unique_violation() => {
                            return Err(Error::FreshProof);
                        }
                        inserted => inserted?,
                    };
                session::issue(
                    self.host,
                    self.headers,
                    &mut tx,
                    Way::Passkey(key),
                    owner.profile_id,
                    owner.version,
                )
                .await?
            }
        };
        store::live(Some(deadline))?;
        if owner.expired() {
            return Err(Error::Unavailable);
        }
        tx.commit().await?;
        Ok(issued)
    }
}
