use super::*;
use std::fs;

const ROOT: &str = r#"<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">"#;
const MESH: &str = concat!(
    r#"<resources><object id="1" type="model"><mesh><vertices>"#,
    r#"<vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="2" z="0"/>"#,
    r#"</vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>"#
);
const BUILD: &str = r#"<build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 33 27 0"/></build>"#;

fn model() -> String {
    format!("{ROOT}{MESH}{BUILD}</model>")
}

fn package(path: &Path, parts: &[(&str, &str)]) {
    let mut archive = ZipWriter::new(File::create(path).unwrap());
    for (name, contents) in parts {
        archive
            .start_file(*name, SimpleFileOptions::default())
            .unwrap();
        archive.write_all(contents.as_bytes()).unwrap();
    }
    archive.finish().unwrap();
}

#[tokio::test]
async fn repack_preserves_only_validated_mesh_and_placement() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("verified-id");
    let output = dir.path().join("plate.3mf");
    let xml = model();
    package(
        &input,
        &[(MODEL, &xml), (TYPES, TYPES_XML), (RELS, RELS_XML)],
    );
    stage(&input, output.clone()).await.unwrap();
    let mut archive = ZipArchive::new(File::open(&output).unwrap()).unwrap();
    assert_eq!(archive.len(), 3);
    let geometry = part(&mut archive, MODEL, MODEL_BYTES).unwrap();
    let geometry = xml_document(&geometry, MODEL_NODES).unwrap();
    let item = geometry
        .descendants()
        .find(|node| node.has_tag_name("item"))
        .unwrap();
    assert_eq!(
        item.attribute("transform"),
        Some("1 0 0 0 1 0 0 0 1 33 27 0")
    );
    let triangle = geometry
        .descendants()
        .find(|node| node.has_tag_name("triangle"))
        .unwrap();
    assert_eq!(
        ["v1", "v2", "v3"].map(|key| triangle.attribute(key)),
        [Some("0"), Some("1"), Some("2")]
    );
    assert_eq!(part(&mut archive, RELS, OPC_BYTES).unwrap(), RELS_XML);
    assert_eq!(stage(&input, output).await, Err(Failure::DiskFull));
}

#[tokio::test]
async fn raw_size_and_required_parts_are_checked_before_slicing() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input");
    assert_eq!(
        stage(&input, dir.path().join("out")).await,
        Err(Failure::InvalidInput)
    );
    let file = File::create(&input).unwrap();
    file.set_len(ARCHIVE_BYTES + 1).unwrap();
    assert_eq!(
        stage(&input, dir.path().join("out")).await,
        Err(Failure::Limit)
    );
    package(&input, &[(MODEL, &model()), (TYPES, TYPES_XML)]);
    assert_eq!(
        stage(&input, dir.path().join("out")).await,
        Err(Failure::InvalidInput)
    );
}

#[tokio::test]
async fn auxiliary_parts_and_embedded_settings_are_invalid_not_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input");
    let xml = model();
    package(
        &input,
        &[
            (MODEL, &xml),
            (TYPES, TYPES_XML),
            (RELS, RELS_XML),
            (
                "Metadata/project_settings.config",
                r#"{"printer_model":"Other","machine_start_gcode":"; test"}"#,
            ),
        ],
    );
    let output = dir.path().join("out");
    assert_eq!(
        stage(&input, output.clone()).await,
        Err(Failure::InvalidInput)
    );
    assert_eq!(fs::metadata(output).unwrap().len(), 0);
}

#[test]
fn xml_rejects_matters_outside_the_prepared_mesh_contract() {
    for text in [
        model().replace("millimeter", "inch"),
        model().replace(r#" type="model""#, r#" type="support""#),
        model().replace(r#" v3="2""#, r#" v3="9""#),
        model().replace(r#" v3="2""#, r#" v3="1""#),
        model().replace(r#" x="0""#, r#" x="NaN""#),
        model().replace(r#" x="0""#, r#" x="20000""#),
        model().replace(r#" objectid="1""#, r#" objectid="2""#),
        model().replace(r#" id="1""#, r#" id="0""#),
        model().replace(r#" id="1""#, r#" id="not-an-id""#),
        model().replace(r#" id="1""#, ""),
        model().replace("33 27 0", "33 27"),
        model().replace("33 27 0", "33 27 0 1"),
        model().replace("33 27 0", "33 27 4"),
        model().replace(r#" z="0""#, r#" z="4""#),
        model().replacen(r#" z="0""#, r#" z="-0.2""#, 1),
        model().replace("<build>", "<build><item objectid=\"1\"><fixture/></item>"),
        model().replace(
            "<build>",
            "<build><item objectid=\"1\" p:path=\"https://example.org\" xmlns:p=\"urn:outside\"/>",
        ),
        model().replace(
            "<triangles>",
            "<triangles><triangle v1=\"0\" v2=\"1\" v3=\"2\" pid=\"5\"/>",
        ),
        model().replace("<build>", "<metadata name=\"Application\"/><build>"),
        format!("{ROOT}<resources/><build/></model>"),
        format!("{ROOT}{MESH}<build/></model>"),
        format!("{ROOT}{MESH}</model>"),
    ] {
        let doc = xml_document(&text, MODEL_NODES).unwrap();
        assert_eq!(
            model::write(doc.root_element(), &mut std::io::sink()),
            Err(Failure::InvalidInput),
            "{text}"
        );
    }
}

#[test]
fn opcs_cannot_select_another_model_or_reinterpret_an_entry() {
    assert_eq!(check_types(TYPES_XML), Ok(()));
    assert_eq!(check_relationship(RELS_XML), Ok(()));
    for xml in [
        RELS_XML.replace("/3D/3dmodel.model", "/3D/other.model"),
        RELS_XML.replace("Id=\"model\"", "Id=\"model\" TargetMode=\"External\""),
        RELS_XML.replace("Id=\"model\"", "Id=\"\""),
        RELS_XML.replace("Relationship Id", "Fixture Id"),
        RELS_XML.replace("/>", "/><Relationship/>"),
    ] {
        assert_eq!(check_relationship(&xml), Err(Failure::InvalidInput));
    }
    for xml in [
        TYPES_XML.replace(MODEL_TYPE, "text/plain"),
        TYPES_XML.replace("Extension=\"model\"", "Extension=\"other\""),
        TYPES_XML.replace("</Types>", "<Override/></Types>"),
        TYPES_XML.replace(MODEL_TYPE, ""),
    ] {
        assert_eq!(check_types(&xml), Err(Failure::InvalidInput));
    }
}

#[test]
fn parse_caps_and_unneeded_xml_payloads_fail_closed() {
    for xml in [
        "<!DOCTYPE model><model/>",
        "<model><?outside src?></model>",
        "<model><!-- ignored? --></model>",
        "<model>not geometry</model>",
        "<model",
    ] {
        assert_eq!(xml_document(xml, 32).err(), Some(Failure::InvalidInput));
    }
    assert_eq!(
        xml_document("<model><x/><x/><x/></model>", 2).err(),
        Some(Failure::Limit)
    );
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("parts");
    package(
        &path,
        &[(TYPES, TYPES_XML), (RELS, RELS_XML), (MODEL, &model())],
    );
    let mut zip = ZipArchive::new(File::open(path).unwrap()).unwrap();
    assert_eq!(part(&mut zip, MODEL, 1), Err(Failure::Limit));
    assert_eq!(
        part(&mut zip, "absent", MODEL_BYTES),
        Err(Failure::InvalidInput)
    );
}

#[test]
fn extension_namespaces_do_not_reach_orca_and_missing_transforms_stay_missing() {
    let source = model().replace(
        r#"<model xmlns="#,
        r#"<model xmlns:outside="urn:outside" xmlns="#,
    );
    let source = source.replace(r#" transform="1 0 0 0 1 0 0 0 1 33 27 0""#, "");
    let doc = xml_document(&source, MODEL_NODES).unwrap();
    let mut normalized = Vec::new();
    model::write(doc.root_element(), &mut normalized).unwrap();
    let normalized = String::from_utf8(normalized).unwrap();
    let normalized = xml_document(&normalized, MODEL_NODES).unwrap();
    assert_eq!(
        normalized
            .root_element()
            .lookup_namespace_uri(Some("outside")),
        None
    );
    let item = normalized
        .descendants()
        .find(|node| node.has_tag_name("item"))
        .unwrap();
    assert_eq!(item.attribute("objectid"), Some("1"));
    assert_eq!(item.attribute("transform"), None);
}

#[test]
fn bad_mesh_structure_and_incomplete_archive_layers_fail() {
    for text in [
        model().replace("<mesh>", "<mesh><fixture/>"),
        model().replace("<mesh>", "<components>"),
        model().replace("</mesh></object>", "</mesh><mesh/></object>"),
        model().replace("<triangles>", "<fixture>"),
        model().replace(r#"<triangle v1="0" v2="1" v3="2"/>"#, ""),
    ] {
        let result = xml_document(&text, MODEL_NODES)
            .and_then(|doc| model::write(doc.root_element(), &mut std::io::sink()));
        assert_eq!(result, Err(Failure::InvalidInput), "{text}");
    }
    let folder = tempfile::tempdir().unwrap();
    let input = folder.path().join("input");
    fs::write(&input, b"not ZIP").unwrap();
    assert_eq!(
        prepare(
            File::open(&input).unwrap(),
            File::create(folder.path().join("output")).unwrap(),
        ),
        Err(Failure::InvalidInput)
    );
}
