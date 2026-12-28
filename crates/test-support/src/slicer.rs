//! Original geometry shared by the offline Slicer owner suites.

/// Read the contract fields and explicit extrusion moves of an Orca toolpath.
pub struct Toolpath<'a>(pub &'a str);

impl<'a> Toolpath<'a> {
    /// Return the engine version from its structured G-code header.
    #[must_use]
    pub fn orca_version(&self) -> Option<&'a str> {
        self.0.lines().find_map(|line| {
            let mut words = line.split_ascii_whitespace();
            let prefix = [words.next(), words.next(), words.next(), words.next()];
            (prefix == [Some(";"), Some("generated"), Some("by"), Some("OrcaSlicer")])
                .then(|| words.next())
                .flatten()
        })
    }

    /// Return one named native setting from the emitted configuration.
    #[must_use]
    pub fn setting(&self, key: &str) -> Option<&'a str> {
        self.0
            .lines()
            .filter_map(|line| line.strip_prefix("; "))
            .filter_map(|line| line.split_once(" = "))
            .find_map(|(name, value)| (name == key).then_some(value))
    }

    /// Count actual commands, not their appearance in metadata or comments.
    #[must_use]
    pub fn count(&self, operation: &str) -> usize {
        self.0
            .lines()
            .filter_map(|line| line.split_ascii_whitespace().next())
            .filter(|word| *word == operation)
            .count()
    }

    /// Parse explicit XY positions from linear moves that include extrusion.
    pub fn extrusion_xy(&self) -> impl Iterator<Item = (f64, f64)> + 'a {
        self.0.lines().filter_map(|line| {
            let mut words = line
                .split_once(';')
                .map_or(line, |(code, _)| code)
                .split_ascii_whitespace();
            if words.next() != Some("G1") || !words.clone().any(|word| word.starts_with('E')) {
                return None;
            }
            let coordinate = |axis| {
                words
                    .clone()
                    .find_map(|word| word.strip_prefix(axis))
                    .and_then(|value| value.parse().ok())
            };
            Some((coordinate('X')?, coordinate('Y')?))
        })
    }
}

/// A binary STL cuboid at X 33–43 mm and Y 27–35 mm, with its base at Z 0.
#[must_use]
pub fn box_stl(height_mm: u8) -> Vec<u8> {
    let h = f32::from(height_mm);
    let vertices = [
        [33.0_f32, 27.0, 0.0],
        [43.0, 27.0, 0.0],
        [43.0, 35.0, 0.0],
        [33.0, 35.0, 0.0],
        [33.0, 27.0, h],
        [43.0, 27.0, h],
        [43.0, 35.0, h],
        [33.0, 35.0, h],
    ];
    let faces = [
        [0, 3, 2, 1],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [1, 2, 6, 5],
        [2, 3, 7, 6],
        [3, 0, 4, 7],
    ];
    let mut stl = vec![0; 80];
    stl.extend(12_u32.to_le_bytes());
    for triangle in faces
        .into_iter()
        .flat_map(|[a, b, c, d]| [[a, b, c], [a, c, d]])
    {
        stl.extend([0; 12]); // Normal inferred from the triangle winding.
        for index in triangle {
            stl.extend(vertices[index].into_iter().flat_map(f32::to_le_bytes));
        }
        stl.extend(0_u16.to_le_bytes());
    }
    stl
}

/// Choose the geometry-only package or the same mesh with an untrusted vendor part.
#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Prepared3mf {
    /// The original prepared geometry with its build item translated to (33, 27, 0).
    GeometryOnly,
    /// The same geometry with a fake target and a harmless embedded hook.
    VendorSettings,
}

/// A prepared 3MF cuboid with the same size and placement as [`box_stl`].
///
/// # Panics
/// Panics if constructing the small in-memory package fails.
#[must_use]
pub fn box_3mf(height_mm: u8, kind: Prepared3mf) -> Vec<u8> {
    use std::{fmt::Write as _, io::Write as _};
    use zip::{ZipWriter, write::SimpleFileOptions};

    let mut model = String::from(
        r#"<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter"><resources><object id="1" type="model"><mesh><vertices>"#,
    );
    for z in [0, height_mm] {
        for (x, y) in [(0, 0), (10, 0), (10, 8), (0, 8)] {
            write!(model, r#"<vertex x="{x}" y="{y}" z="{z}"/>"#).unwrap();
        }
    }
    model.push_str("</vertices><triangles>");
    for [a, b, c, d] in [
        [0, 3, 2, 1],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [1, 2, 6, 5],
        [2, 3, 7, 6],
        [3, 0, 4, 7],
    ] {
        write!(
            model,
            r#"<triangle v1="{a}" v2="{b}" v3="{c}"/><triangle v1="{a}" v2="{c}" v3="{d}"/>"#
        )
        .unwrap();
    }
    model.push_str(
        r#"</triangles></mesh></object></resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 33 27 0"/></build></model>"#,
    );
    let mut zip = ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, bytes) in [
        ("[Content_Types].xml", br#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>"#.as_slice()),
        ("_rels/.rels", br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/></Relationships>"#.as_slice()),
        ("3D/3dmodel.model", model.as_bytes()),
    ] {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
        zip.write_all(bytes).unwrap();
    }
    if kind == Prepared3mf::VendorSettings {
        zip.start_file(
            "Metadata/project_settings.config",
            SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(
            br#"{"printer_model":"Not selected","machine_start_gcode":"; fixture-note"}"#,
        )
        .unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[cfg(test)]
mod tests {
    use super::Toolpath;

    #[test]
    fn read_commands_settings_and_explicit_xy_extrusion_not_comments() {
        let source = "\
; generated by OrcaSlicer 2.5.5
; printer_settings_id = Test 0.4
; G28
G28
G1 X1 Y2 ; E4 is only in a comment
G1 X3 Y4 E0.2
G1 X5 E0.3
G1 Xbad Y4 E0.4
";
        let path = Toolpath(source);
        assert_eq!(path.orca_version(), Some("2.5.5"));
        assert_eq!(path.setting("printer_settings_id"), Some("Test 0.4"));
        assert_eq!(path.setting("print_settings_id"), None);
        assert_eq!(path.count("G28"), 1);
        assert_eq!(path.extrusion_xy().collect::<Vec<_>>(), [(3., 4.)]);
        assert_eq!(
            Toolpath("G28 ; generated by OrcaSlicer 2.5.5").orca_version(),
            None
        );
    }
}
