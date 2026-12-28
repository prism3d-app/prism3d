//! Original geometry shared by the offline Slicer owner suites.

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
