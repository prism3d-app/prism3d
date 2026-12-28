use super::*;

async fn retained_ams_entry(rig: &Rig) -> Uuid {
    let ams = id::<Uuid>(31);
    // Seed a retained Machines projection, not an interactive history entry.
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query(
            "insert into drying_entries
         (id,place_kind,started_at,ams_spot_id,ams_source,ams_run,temperature_celsius,ams_unit_name)
         values ($1,'ams',$2,$3,$4,$5,46,'Fixture AMS')"
        )
        .bind(ams)
        .bind(time(rig.at(-1800)))
        .bind(id::<Uuid>(32))
        .bind(id::<Uuid>(33))
        .bind(id::<Uuid>(34)),
        execute
    )
    .unwrap();
    owner_sql!(
        &rig.db.pool,
        sqlx::query("insert into drying_entry_spools (drying_entry_id,spool_id) values ($1,$2)")
            .bind(ams)
            .bind(id::<Uuid>(6)),
        execute
    )
    .unwrap();
    ams
}

#[tokio::test]
async fn only_manual_history_accepts_a_persons_edit_alongside_the_plan_and_ams_record() {
    let rig = Rig::new(false).await;
    rig.sensor(-200).await;
    let plan = rig.manual_plan(-120).await;
    let member = workshop_client("member");
    let manual = expect(
        member.post(rig.path("drying")).json(&json!({
            "place":"DRY","spools":["A2222"], "temperature_celsius":40,"hours":2,
            "started_at":rig.at(-9000)
        })),
        201,
    )
    .await;
    let ams = retained_ams_entry(&rig).await;
    rig.measure(1, rig.at(-80), reading(53.5)).await;
    let active = rig.only_plan(plan, "active", Some(53.5)).await;
    rig.finish_plan(&active, rig.at(-60)).await;
    let spool = rig.path("spools/A2222");
    let page = expect(member.get(&spool), 200).await;
    let entries = &page["drying"];
    assert_eq!(entries.as_array().unwrap().len(), 3);
    assert_eq!(entries[0]["automatic_session_id"], json!(plan));
    assert_eq!(entries[0]["peak_temperature_celsius"], 53.5);
    assert_eq!(entries[0]["target_temperature_celsius"], 55);
    assert_eq!(entries[0]["temperature_celsius"], Value::Null);
    super::super::super::assert_duration(&entries[0], 60.);
    assert_eq!(entries[1]["id"], json!(ams));
    assert_eq!(entries[1]["from_ams"], true);
    assert_eq!(entries[1]["temperature_celsius"], 46);
    assert_eq!(entries[2]["id"], manual["id"]);
    assert_eq!(entries[2]["from_ams"], false);
    assert_eq!(entries[2]["temperature_celsius"], 40);
    let edit = json!({"temperature_celsius":44,"hours":1,"started_at":rig.at(-8000)});
    for (index, status) in [(0, 409), (1, 409), (2, 204)] {
        let id = entries[index]["id"].as_str().unwrap();
        let url = rig.path(&format!("drying/{id}"));
        expect(workshop_client("guest").patch(&url).json(&edit), 403).await;
        expect(member.patch(url).json(&edit), status).await;
    }
    let updated = expect(member.get(&spool), 200).await;
    let history = &updated["drying"];
    assert_eq!(history[0], entries[0]);
    assert_eq!(history[1], entries[1]);
    assert_eq!(history[2]["temperature_celsius"], 44);
    for index in [1, 2] {
        assert_eq!(history[index]["automatic_session_id"], Value::Null);
        assert_eq!(history[index]["peak_temperature_celsius"], Value::Null);
        assert_eq!(history[index]["target_temperature_celsius"], Value::Null);
    }
}
