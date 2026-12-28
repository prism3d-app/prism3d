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
