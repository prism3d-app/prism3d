use std::{collections::BTreeMap, ffi::OsString, path::Path};

use prism3d_contracts::slicer_v2::{
    CuratedProfile, Failure, Preview, Profiles, Settings, Target, Unavailable,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{VERSION, stock};

const MACHINE_FILE: &str = "machine.json";
const PROCESS_FILE: &str = "process.json";
const SETTINGS_FILES: &str = "machine.json;process.json";
const FILAMENT_FILE: &str = "filament.json";
const PRESET_BYTES: usize = 128 * 1024;
const UNSUPPORTED: Failure = Failure::Unavailable(Unavailable::UnsupportedSettings);

// These options can evaluate custom G-code or invoke other code, even on
// a geometry-only slice. Validate, never replace a nonempty value.
const HOOKS: &[&str] = &[
    "before_layer_change_gcode",
    "change_extrusion_role_gcode",
    "change_filament_gcode",
    "file_start_gcode",
    "filament_change_extrusion_role_gcode",
    "filament_end_gcode",
    "filament_start_gcode",
    "layer_change_gcode",
    "machine_end_gcode",
    "machine_pause_gcode",
    "machine_start_gcode",
    "printing_by_object_gcode",
    "process_change_extrusion_role_gcode",
    "template_custom_gcode",
    "time_lapse_gcode",
    "wrapping_detection_gcode",
];

/// One reviewed, inheritance-resolved native STL preset tuple.
///
/// Only trusted release code supplies these bytes. Preserve upstream
/// provenance and settings; never pass an uploaded or downloaded user preset.
pub struct Preset {
    /// Exact Prism3D maker, model and nozzle allowed to use this tuple.
    pub target: Target,
    /// Resolved Orca machine JSON.
    pub machine: &'static [u8],
    /// Resolved Orca process JSON.
    pub process: &'static [u8],
    /// Resolved Orca filament JSON.
    pub filament: &'static [u8],
}

pub(super) struct Catalog {
    entries: Vec<Entry>,
    pub version: String,
}

pub(super) struct Entry {
    target: Target,
    profiles: Profiles,
    source: Source,
}

enum Source {
    HookFree([&'static [u8]; 3]),
    StockU1(stock::Installation),
}

impl Catalog {
    pub(super) fn stock_u1(installation: stock::Installation) -> Self {
        let version = format!("{VERSION}+{}", installation.identity());
        Self {
            entries: vec![Entry {
                target: stock::target(),
                profiles: stock::profiles(),
                source: Source::StockU1(installation),
            }],
            version,
        }
    }

    pub(super) fn new(presets: Vec<Preset>) -> Result<Self, Failure> {
        if presets.is_empty() {
            return Err(Failure::Unavailable(Unavailable::UnsupportedPrinter));
        }
        let mut entries: Vec<Entry> = Vec::with_capacity(presets.len());
        let mut digest = Sha256::new();
        for preset in presets {
            let files = [preset.machine, preset.process, preset.filament];
            let entry = Entry::check(preset)?;
            if entries
                .iter()
                .any(|prior| prior.target == entry.target && prior.profiles == entry.profiles)
            {
                return Err(UNSUPPORTED);
            }
            let target = serde_json::to_vec(&entry.target).or(Err(UNSUPPORTED))?;
            digest.update(Sha256::digest(target));
            for bytes in files {
                digest.update(Sha256::digest(bytes));
            }
            entries.push(entry);
        }
        let version = format!("{VERSION}+{}", super::hex(&digest.finalize()));
        Ok(Self { entries, version })
    }

    pub(super) fn curated_profiles(&self) -> Vec<CuratedProfile> {
        // Hook-free presets supplied by the direct probe are not a release offer.
        self.entries
            .iter()
            .filter_map(|entry| match &entry.source {
                Source::StockU1(_) => Some(CuratedProfile {
                    target: entry.target.clone(),
                    settings: Settings::OrcaSlicer(entry.profiles.clone()),
                    preview: Some(Preview::OrcaU1Deposition),
                }),
                Source::HookFree(_) => None,
            })
            .collect()
    }

    pub(super) fn select(
        &self,
        target: &Target,
        settings: &Settings,
    ) -> Result<&Entry, Unavailable> {
        let mut candidates = self.entries.iter().filter(|entry| &entry.target == target);
        let first = candidates.next().ok_or(Unavailable::UnsupportedPrinter)?;
        let Settings::OrcaSlicer(profiles) = settings else {
            return Err(Unavailable::UnsupportedSettings);
        };
        std::iter::once(first)
            .chain(candidates)
            .find(|entry| &entry.profiles == profiles)
            .ok_or(Unavailable::UnsupportedSettings)
    }
}

impl Entry {
    fn check(preset: Preset) -> Result<Self, Failure> {
        // A hook-free stand-in is not a stock U1 profile.
        if preset.target.model == stock::MODEL {
            return Err(UNSUPPORTED);
        }
        let machine = config(preset.machine, "machine")?;
        let process = config(preset.process, "process")?;
        let filament = config(preset.filament, "filament")?;
        check_machine(&machine, &preset.target)?;
        Ok(Self {
            target: preset.target,
            profiles: Profiles {
                printer: name(&machine)?,
                process: name(&process)?,
                filaments: vec![name(&filament)?],
                overrides: BTreeMap::new(),
            },
            source: Source::HookFree([preset.machine, preset.process, preset.filament]),
        })
    }

    pub(super) fn arguments(&self) -> Vec<OsString> {
        match &self.source {
            Source::HookFree(_) => [
                "--load-settings",
                SETTINGS_FILES,
                "--load-filaments",
                FILAMENT_FILE,
            ]
            .map(OsString::from)
            .into(),
            Source::StockU1(installation) => installation.arguments(),
        }
    }

    pub(super) async fn stage(&self, scratch: &Path) -> Result<(), Failure> {
        let Source::HookFree(files) = &self.source else {
            return Ok(());
        };
        for (name, bytes) in [MACHINE_FILE, PROCESS_FILE, FILAMENT_FILE]
            .into_iter()
            .zip(files)
        {
            tokio::fs::write(scratch.join(name), bytes)
                .await
                .or(Err(Failure::DiskFull))?;
        }
        Ok(())
    }
}

fn config(bytes: &[u8], kind: &str) -> Result<Value, Failure> {
    if bytes.len() > PRESET_BYTES {
        return Err(UNSUPPORTED);
    }
    let value: Value = serde_json::from_slice(bytes).or(Err(UNSUPPORTED))?;
    if value["type"].as_str() != Some(kind) || value["from"].as_str() != Some("system") {
        return Err(UNSUPPORTED);
    }
    let inherits = value
        .get("inherits")
        .is_none_or(|field| field.as_str() == Some(""));
    let no_external_code = ["plugins", "post_process"].into_iter().all(|field| {
        value
            .get(field)
            .is_none_or(|field| field.as_array().is_some_and(Vec::is_empty))
    });
    if !inherits || !no_external_code || HOOKS.iter().any(|field| !disabled(value.get(field))) {
        return Err(UNSUPPORTED);
    }
    Ok(value)
}

fn disabled(value: Option<&Value>) -> bool {
    match value {
        None => true,
        Some(Value::String(value)) => value.trim().is_empty(),
        Some(Value::Array(values)) => values
            .iter()
            .all(|value| value.as_str().is_some_and(|s| s.trim().is_empty())),
        _ => false,
    }
}

fn check_machine(value: &Value, target: &Target) -> Result<(), Failure> {
    let nozzle = target.nozzle_microns.get();
    let millimeters = format!("{}.{:03}", nozzle / 1000, nozzle % 1000);
    let diameter = millimeters.trim_end_matches('0').trim_end_matches('.');
    // Orca has nonempty built-in start/end defaults. A resolved hook-free
    // machine must explicitly disable both instead of inheriting them.
    let explicit = ["machine_start_gcode", "machine_end_gcode"]
        .into_iter()
        .all(|key| value[key].as_str() == Some(""));
    let correct_nozzle = value["nozzle_diameter"].as_array().is_some_and(|sizes| {
        let [size] = sizes.as_slice() else {
            return false;
        };
        size.as_str().is_some_and(|size| {
            size == diameter
                || (size.contains('.')
                    && size.trim_end_matches('0').trim_end_matches('.') == diameter)
        })
    });
    if explicit && correct_nozzle && value["printer_model"].as_str() == Some(target.model.as_str())
    {
        Ok(())
    } else {
        Err(UNSUPPORTED)
    }
}

fn name(value: &Value) -> Result<String, Failure> {
    value["name"]
        .as_str()
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
        .ok_or(UNSUPPORTED)
}

#[cfg(test)]
mod tests {
    mod u1;

    use super::*;
    use prism3d_contracts::slicer_v2::Maker;

    #[test]
    fn a_hook_free_stand_in_cannot_claim_stock_u1() {
        let fake = Preset {
            target: stock::target(),
            machine: br#"{"type":"machine","from":"system","name":"Replacement",
                "printer_model":"Snapmaker U1","nozzle_diameter":["0.4"],"machine_start_gcode":"","machine_end_gcode":""}"#,
            ..preset()
        };
        assert!(matches!(Catalog::new(vec![fake]), Err(UNSUPPORTED)));
    }

    const MACHINE: &[u8] = br#"{"type":"machine","from":"system","name":"Fixture 0.4",
        "printer_model":"Fixture","nozzle_diameter":["0.40"],"machine_start_gcode":"","machine_end_gcode":""}"#;
    const PROCESS: &[u8] = br#"{"type":"process","from":"system","name":"Fixture Fine"}"#;
    const FILAMENT: &[u8] = br#"{"type":"filament","from":"system","name":"Fixture PLA"}"#;

    fn preset() -> Preset {
        Preset {
            target: Target {
                maker: Maker::Other,
                model: "Fixture".into(),
                nozzle_microns: 400.try_into().unwrap(),
            },
            machine: MACHINE,
            process: PROCESS,
            filament: FILAMENT,
        }
    }

    #[tokio::test]
    async fn only_the_exact_tuple_stages_original_native_bytes() {
        let catalog = Catalog::new(vec![preset()]).unwrap();
        let target = preset().target;
        let profiles = Profiles {
            printer: "Fixture 0.4".into(),
            process: "Fixture Fine".into(),
            filaments: vec!["Fixture PLA".into()],
            overrides: BTreeMap::new(),
        };
        let settings = Settings::OrcaSlicer(profiles.clone());
        let entry = catalog.select(&target, &settings).unwrap();
        let scratch = tempfile::tempdir().unwrap();
        entry.stage(scratch.path()).await.unwrap();
        assert_eq!(
            tokio::fs::read(scratch.path().join(MACHINE_FILE))
                .await
                .unwrap(),
            MACHINE
        );
        assert_eq!(
            entry.stage(&scratch.path().join("absent")).await,
            Err(Failure::DiskFull)
        );
        let mut changed = profiles.clone();
        changed
            .overrides
            .insert("layer_height".into(), "0.2".into());
        let wrong = [
            Settings::PrusaSlicer(profiles),
            Settings::OrcaSlicer(changed),
        ];
        for settings in wrong {
            assert_eq!(
                catalog.select(&target, &settings).err(),
                Some(Unavailable::UnsupportedSettings)
            );
        }
        for target in [
            Target {
                model: "Snapmaker U1".into(),
                ..target.clone()
            },
            Target {
                maker: Maker::Prusa,
                ..target.clone()
            },
            Target {
                nozzle_microns: 600.try_into().unwrap(),
                ..target
            },
        ] {
            assert_eq!(
                catalog.select(&target, &settings).err(),
                Some(Unavailable::UnsupportedPrinter)
            );
        }
    }

    #[test]
    fn inheritance_hooks_and_ambiguous_catalog_entries_are_refused() {
        for process in [
            b"not JSON".as_slice(),
            MACHINE,
            br#"{"type":"process","from":"system","name":"From desktop","inherits":"Default"}"#,
            br#"{"type":"process","from":"system","name":"With hook","post_process":["fixture"]}"#,
            br#"{"type":"process","from":"system","name":"With hook","machine_start_gcode":"fixture"}"#,
            br#"{"type":"process","from":"system","name":"With hook","plugins":false}"#,
            br#"{"type":"process","from":"system","name":""}"#,
        ] {
            assert!(matches!(
                Catalog::new(vec![Preset { process, ..preset() }]),
                Err(UNSUPPORTED)
            ));
        }
        assert!(matches!(
            Catalog::new(vec![preset(), preset()]),
            Err(UNSUPPORTED)
        ));
        assert!(matches!(
            Catalog::new(vec![]),
            Err(Failure::Unavailable(Unavailable::UnsupportedPrinter))
        ));
        let mut wrong = preset();
        wrong.target.nozzle_microns = 600.try_into().unwrap();
        assert!(matches!(Catalog::new(vec![wrong]), Err(UNSUPPORTED)));
    }

    #[test]
    fn changing_native_bytes_changes_the_retry_version() {
        let before = Catalog::new(vec![preset()]).unwrap();
        let process =
            br#"{"type":"process","from":"system","name":"Fixture Fine","layer_height":"0.26"}"#;
        let after = Catalog::new(vec![Preset {
            process,
            ..preset()
        }])
        .unwrap();
        assert_ne!(before.version, after.version);
    }
}
