//! File import uses known product names for automatic matches and keeps weaker color suggestions
//! for review. These small catalogs include conflicting rows a broad matcher could select.

use std::sync::atomic::{AtomicUsize, Ordering};

use filament::catalog::Catalog;
use filament::import::Source;
use filament::import::commit::{Choices, commit};
use filament::import::plan::{By, Match, Yours, preview};
use filament::import::read;
use uuid::Uuid;

const ROWS: &str = r#"
insert into brands (id, name, origin) values
  ('bambu', 'Bambu Lab', 'ofdb'), ('overture', 'Overture', 'ofdb'),
  ('polar', 'Polar Filament', 'ofdb'), ('panchroma', 'Panchroma', 'ofdb'),
  ('poly', 'Polymaker', 'ofdb'), ('siraya', 'Siraya Tech', 'ofdb'),
  ('ninja', 'NinjaTek', 'ofdb'), ('ovv', 'OVV3D', 'ofdb');
insert into filaments (id, brand_id, name, material, origin) values
  ('support', 'bambu', 'Support for PLA', 'PLA-S', 'ofdb'),
  ('petg', 'overture', 'PETG', 'PETG', 'ofdb'),
  ('petg-basic', 'overture', 'PETG Basic', 'PETG', 'ofdb'),
  ('pla-pro', 'overture', 'PLA Professional', 'PLA', 'ofdb'),
  ('pha', 'polar', 'Biodegradable Pha', 'PHA', 'ofdb'),
  ('translucent', 'panchroma', 'Translucent PLA', 'PLA', 'ofdb'),
  ('panchroma-pla', 'poly', 'Panchroma PLA', 'PLA', 'ofdb'),
  ('gf', 'siraya', 'Fibreheart ASA-GF', 'ASA', 'ofdb'),
  ('ninjaflex', 'ninja', 'NinjaFlex TPU', 'TPU', 'ofdb'),
  ('cheetah', 'ninja', 'Cheetah TPU', 'TPU', 'ofdb'),
  ('matte', 'ovv', 'Matte PLA', 'PLA', 'ofdb'),
  ('wood-walnut', 'ovv', 'PLA', 'PLA', 'ofdb');
insert into colors (id, filament_id, name, hex, origin) values
  ('support-white', 'support', 'White', '#FFFFFF', 'ofdb'),
  ('petg-magenta', 'petg', 'Magenta', '#C80181', 'ofdb'),
  ('petg-basic-magenta', 'petg-basic', 'Magenta', '#C80181', 'ofdb'),
  ('0c8ae630-1eba-41bb-8296-96b642ea2321', 'petg', 'Green', '#089A45', 'ofdb'),
  ('petg-basic-green', 'petg-basic', 'Green', '#38AF69', 'ofdb'),
  ('petg-clear', 'petg', 'Transparent', '#F5F5F4', 'ofdb'),
  ('pro-black', 'pla-pro', 'Black', '#000000', 'ofdb'),
  ('pha-black', 'pha', 'Black', '#1D1D1D', 'ofdb'),
  ('translucent-cyan', 'translucent', 'Cyan', '#08ABFB', 'ofdb'),
  ('translucent-yellow', 'translucent', 'Yellow', '#F9ED3D', 'ofdb'),
  ('celestial-white', 'panchroma-pla', 'Celestial White', '#DCDAD0', 'ofdb'),
  ('celestial-blue', 'panchroma-pla', 'Celestial Blue', '#6ADCF7', 'ofdb'),
  ('gf-black', 'gf', 'Black', '#000000', 'ofdb'),
  ('ninjaflex-flamingo', 'ninjaflex', 'Flamingo Pink', '#F06E92', 'ofdb'),
  ('ninjaflex-black', 'ninjaflex', 'Midnight Black', '#000000', 'ofdb'),
  ('cheetah-black', 'cheetah', 'Midnight Black', '#000000', 'ofdb'),
  ('cherry', 'matte', 'Wood Cherry', '#8E5850', 'ofdb'),
  ('oak', 'matte', 'Wood Oak', '#DBC9AD', 'ofdb'),
  ('walnut', 'wood-walnut', 'Walnut Wood', '#81615D', 'ofdb');
"#;

const SPECIALTY_ROWS: &str = r#"
insert into brands (id, name, origin) values
  ('snapmaker', 'Snapmaker', 'ofdb'), ('isanmate', 'iSANMATE', 'ofdb'),
  ('esun', 'eSUN', 'ofdb'), ('geeetech', 'Geeetech', 'ofdb'),
  ('amolen', 'Amolen', 'ofdb');
insert into filaments (id, brand_id, name, material, origin) values
  ('snap-fast', 'snapmaker', 'SnapSpeed PLA', 'PLA', 'ofdb'),
  ('snap-basic', 'snapmaker', 'Basic PLA', 'PLA', 'ofdb'),
  ('snap-silk', 'snapmaker', 'Silk PLA', 'PLA', 'ofdb'),
  ('recycled', 'brand-prusa', 'rPLA', 'PLA', 'ofdb'),
  ('woodfill', 'brand-prusa', 'PLA Woodfill', 'PLA', 'ofdb'),
  ('pc-blend', 'brand-prusa', 'PC Blend', 'PC', 'ofdb'),
  ('prusament-petg-v0', 'brand-prusa', 'PETG V0', 'PETG', 'ofdb'),
  ('isan-asa', 'isanmate', 'ASA', 'ASA', 'ofdb'),
  ('esun-pa-cf', 'esun', 'PA-CF', 'PA-CF', 'ofdb'),
  ('esun-pa12-cf', 'esun', 'PA12-CF', 'PA12', 'ofdb'),
  ('geeetech-silk', 'geeetech', 'Silk PLA', 'PLA', 'ofdb'),
  ('amolen-glow', 'amolen', 'Glow PLA', 'PLA', 'ofdb'),
  ('peba-air', 'siraya', 'Rebound PEBA Air 95A', 'PEBA', 'ofdb'),
  ('peba-firm', 'siraya', 'Rebound PEBA 95A', 'PEBA', 'ofdb');
insert into colors (id, filament_id, name, hex, origin) values
  ('fast-black', 'snap-fast', 'Black', '#080A0D', 'ofdb'),
  ('fast-pearl', 'snap-fast', 'Pearl White', '#E2DEDB', 'ofdb'),
  ('basic-black', 'snap-basic', 'Black', '#000000', 'ofdb'),
  ('basic-white', 'snap-basic', 'White', '#FFFFFF', 'ofdb'),
  ('silk-pearl', 'snap-silk', 'Pearl White', '#E2DEDB', 'ofdb'),
  ('risotto', 'recycled', 'Risotto Pigment', '#CCC9C0', 'ofdb'),
  ('corn-catalog-conflict', 'recycled', 'Corn', '#CCC9C0', 'ofdb'),
  ('corn-pigment', 'recycled', 'Corn Pigment', '#B37B47', 'ofdb'),
  ('wood-chocolate', 'woodfill', 'Chocolate Brown', '#866C56', 'ofdb'),
  ('pc-urban', 'pc-blend', 'Urban Grey', '#999596', 'ofdb'),
  ('petg-ultraglow', 'prusa-petg', 'Ultraglow Green', '#EEFCE6', 'ofdb'),
  ('petg-jet', 'prusa-petg', 'Jet Black', '#292B2B', 'ofdb'),
  ('petg-v0-jet', 'prusament-petg-v0', 'Jet Black', '#24292A', 'ofdb'),
  ('asa-red', 'isan-asa', 'Red', '#DE1619', 'ofdb'),
  ('asa-black', 'isan-asa', 'Black', '#000000', 'ofdb'),
  ('pa-cf-black', 'esun-pa-cf', 'Black', '#000000', 'ofdb'),
  ('pa12-cf-black', 'esun-pa12-cf', 'Black', '#000000', 'ofdb'),
  ('silk-silver', 'geeetech-silk', 'Metallic Silver', '#ABACB0', 'ofdb'),
  ('amolen-green', 'amolen-glow', 'Green', '#00CC00', 'ofdb'),
  ('amolen-firefly', 'amolen-glow', 'Firefly Green', '#00CC00', 'ofdb'),
  ('peba-air-black', 'peba-air', 'Black', '#000000', 'ofdb'),
  ('peba-firm-black', 'peba-firm', 'Black', '#000000', 'ofdb');
"#;

const PETG_GREEN: &str = "0c8ae630-1eba-41bb-8296-96b642ea2321";
const HEADER: &str = "short_code,brand,material,material_type,color,rgb";

fn catalog(additions: &str) -> Catalog {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "prism3d-import-names-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    test_support::write_catalog(
        &dir,
        test_support::CATALOG_SCHEMA,
        &format!("{}{ROWS}{additions}", test_support::CATALOG_ROWS),
    );
    let catalog = Catalog::open(&dir).expect("catalog read").expect("catalog");
    std::fs::remove_dir_all(dir).expect("remove temporary fixture");
    catalog
}

fn matches(rows: &str, additions: &str) -> Vec<Match> {
    let catalog = catalog(additions);
    let file = format!("{HEADER}\n{rows}");
    let spools = read(Source::FilamentProfiles, file.as_bytes()).expect("file read");
    preview(
        Source::FilamentProfiles,
        &spools,
        &catalog,
        &Yours::default(),
    )
    .expect("preview")
    .filaments
    .into_iter()
    .map(|filament| filament.found)
    .collect()
}

fn link(found: &Match) -> (&str, By) {
    match found {
        Match::Matched { color, by } => (&color.id, *by),
        other => panic!("expected a match, got {other:?}"),
    }
}

fn suggestions(found: &Match) -> Vec<&str> {
    match found {
        Match::Choose { colors } => colors.iter().map(|color| color.id.as_str()).collect(),
        other => panic!("expected a choice, got {other:?}"),
    }
}

#[test]
fn a_verified_product_alias_and_an_unambiguous_shade_match_without_requiring_the_same_swatch() {
    let found = matches(
        "a1,Bambu Lab,PLA,Support,Support for PLA White,\n\
         a2,Overture,PETG,High Speed,Magenta,#C80181\n\
         a3,Overture,PETG,High Speed,Green,#68D998\n\
         a4,Overture,PLA+/Pro,Basic,Black,\n\
         a5,Polar Filament,PHA,,Black,\n\
         a6,Polymaker,PLA,Translucent,Cyan,\n\
         a7,Polymaker,PLA,Translucent,Yellow,\n\
         a8,Siraya Tech,ASA,GF,Black,\n\
         a9,NinjaTek,TPU,85A,Flamingo,\n\
         b1,NinjaTek,TPU,85A,Midnight Black,\n\
         b2,Polymaker,PLA,Panchroma Translucent,Cyan,\n\
         b3,Bambu Lab,PLA,Support for PLA,White,\n\
         b4,Overture,PLA,PLA Pro,Black,\n\
         b5,Polymaker,PLA,Panchroma Starlight,Celestial White,#DCDAD0\n",
        "",
    );
    assert_eq!(
        found.iter().map(link).collect::<Vec<_>>(),
        [
            ("support-white", By::Names),
            ("petg-magenta", By::Names),
            (PETG_GREEN, By::Names),
            ("pro-black", By::Names),
            ("pha-black", By::Names),
            ("translucent-cyan", By::Names),
            ("translucent-yellow", By::Names),
            ("gf-black", By::Names),
            ("ninjaflex-flamingo", By::Names),
            ("ninjaflex-black", By::Names),
            ("translucent-cyan", By::Names),
            ("support-white", By::Names),
            ("pro-black", By::Names),
            ("celestial-white", By::Names),
        ]
    );
}

#[test]
fn a_same_maker_shade_in_another_product_is_suggested_but_not_linked() {
    let found = matches(
        "a1,Polymaker,PLA,Panchroma Starlight,Celestial Blue,\n\
         a2,Overture,PETG,Translucent,Transparent,#777777\n\
         a5,Overture,PETG,Experimental,Green,#38AF69\n\
         a6,Overture,PLA,Experimental,Magenta,\n\
         a7,Example Maker,PLA,Translucent,Cyan,#08ABFB\n",
        "",
    );
    assert_eq!(suggestions(&found[0]), ["celestial-blue"]);
    assert_eq!(suggestions(&found[1]), ["petg-clear"]);
    assert_eq!(suggestions(&found[2]), ["petg-basic-green", PETG_GREEN]);
    assert_eq!(found[3], Match::NotInCatalog);
    assert_eq!(found[4], Match::NotInCatalog);
}

#[test]
fn verified_maker_names_and_shade_spellings_link_without_switching_formulations() {
    let found = matches(
        "a1,Snapmaker,PLA,High Speed,Black,#080A0D\n\
         a2,Snapmaker,PLA,High Speed,Pearl White,#E2DEDB\n\
         a3,Prusament,PLA,Recycled,Risotto,#CCC9C0\n\
         a4,Prusament,PLA,Recycled,Corn,#B27B46\n\
         a5,Prusament,PLA,Wood,Chocolate Brown,#8A6F57\n\
         a6,Prusament,PC,Tough,Urban Grey,#999596\n\
         a7,Prusament,PETG,Glow,Ultraglow Green,#72FD7C\n\
         a8,Prusa,PETG,Basic,Jet Black,#292B2B\n\
         a9,iSanmate,ASA,Basic,Red,#FF0000\n\
         b1,eSUN,PA (Nylon),CF,Black,#000000\n\
         b2,Geeetech,PLA,Silk,Silver,#7C7D7E\n\
         b3,Amolen,PLA,Glow,in the Dark Green,#69F76B\n\
         b4,Siraya Tech,PEBA,Air,Black,#000000\n\
         b5,OVV3D,PLA,Wood,Cherry Wood,\n\
         b6,OVV3D,PLA,Wood,Oakwood,\n\
         b7,OVV3D,PLA,Wood,Black Walnut,\n",
        SPECIALTY_ROWS,
    );
    let expected = [
        "fast-black",
        "fast-pearl",
        "risotto",
        "corn-pigment",
        "wood-chocolate",
        "pc-urban",
        "petg-ultraglow",
        "petg-jet",
        "asa-red",
        "pa-cf-black",
        "silk-silver",
        "amolen-green",
        "peba-air-black",
        "cherry",
        "oak",
        "walnut",
    ];
    assert_eq!(
        found.iter().map(link).collect::<Vec<_>>(),
        expected.map(|id| (id, By::Names))
    );
}

#[test]
fn a_missing_shade_or_unverified_material_grade_does_not_inherit_another_products_color() {
    let found = matches(
        "a1,Snapmaker,PLA,High Speed,White,#FFFFFF\n\
         a2,iSanmate,ASA,GF,Black,#000000\n\
         a3,Prusament,PLA,Recycled,Corn,\n\
         a4,Prusament,PETG,Glow,Jet Black,#292B2B\n",
        SPECIALTY_ROWS,
    );
    assert_eq!(suggestions(&found[0]), ["basic-white"]);
    assert_eq!(suggestions(&found[1]), ["asa-black"]);
    assert_eq!(
        suggestions(&found[2]),
        ["corn-catalog-conflict", "corn-pigment"]
    );
    assert_eq!(suggestions(&found[3]), ["petg-jet", "petg-v0-jet"]);
}

#[test]
fn an_alias_still_requires_a_named_unambiguous_shade_to_auto_link() {
    let found = matches(
        "a1,Overture,PETG,High Speed,Green,\n\
         a2,Overture,PETG,High Speed,,\n\
         a3,Polar Filament,PHA,,Blue,\n",
        "insert into colors (id, filament_id, name, hex, origin) values
           ('petg-second-green', 'petg', 'Green', '#07FF11', 'ofdb');",
    );
    assert_eq!(suggestions(&found[0]), [PETG_GREEN, "petg-second-green"]);
    assert_eq!(
        found[1],
        Match::FilamentOnly {
            filament_id: "petg".into(),
        }
    );
    assert_eq!(
        found[2],
        Match::FilamentOnly {
            filament_id: "pha".into(),
        }
    );
}

#[test]
fn an_unmeasured_duplicate_is_not_ruled_out_by_another_colors_swatch() {
    let found = matches(
        "a1,Overture,PETG,High Speed,Green,#089A45\n",
        "insert into colors (id, filament_id, name, origin) values
           ('petg-unmeasured-green', 'petg', 'Green', 'ofdb');",
    );
    assert_eq!(
        suggestions(&found[0]),
        [PETG_GREEN, "petg-unmeasured-green"]
    );
}

#[test]
fn nearby_swatches_for_a_verified_shade_do_not_hide_its_match() {
    let found = matches("a1,Overture,PLA+/Pro,Basic,Black,\"#0D110E,#000000\"\n", "");
    assert_eq!(link(&found[0]), ("pro-black", By::Names));
}

#[test]
fn contrasting_swatches_keep_an_aliased_color_in_review() {
    let found = matches("a1,Overture,PLA+/Pro,Basic,Black,\"#0D110E,#FFFFFF\"\n", "");
    assert_eq!(suggestions(&found[0]), ["pro-black"]);
}

#[test]
fn import_links_a_verified_alias_by_default_but_retains_the_files_swatch() {
    let catalog = catalog("");
    let file = format!("{HEADER}\na1,Overture,PETG,High Speed,Green,#68D998\n");
    let spools = read(Source::FilamentProfiles, file.as_bytes()).expect("file read");
    let yours = Yours::default();
    let shown = preview(Source::FilamentProfiles, &spools, &catalog, &yours).expect("preview");
    let choices: Choices = serde_json::from_str("{}").expect("default import choices");
    let imported = commit(&spools, &shown, &choices, &yours, &catalog).expect("import");
    assert_eq!(imported.spools.len(), 1);
    assert_eq!(
        imported.spools[0].catalog_id,
        Some(Uuid::parse_str(PETG_GREEN).expect("fixture UUID"))
    );
    assert_eq!(
        serde_json::to_value(&imported.spools[0].edits).expect("edits")["color.hex"],
        "#68D998"
    );
}
