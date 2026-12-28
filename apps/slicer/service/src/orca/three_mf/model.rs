use std::{collections::BTreeSet, io::Write};

use prism3d_contracts::slicer_v2::Failure;
use roxmltree::Node;

const CORE: &str = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const COORDINATE_LIMIT: f64 = 10_000.0;
// Smallest useful coefficient at slicer resolution. Bound spellings of
// subnormal floats without changing accepted geometry.
const SMALLEST_NONZERO: f64 = 1e-12;

/// Re-emit only validated geometry using literal ASCII element and attribute
/// names. Orca never parses the caller's XML, even if its parser disagrees.
pub(super) fn write(root: Node<'_, '_>, output: &mut impl Write) -> Result<(), Failure> {
    element(root, "model", &["unit"])?;
    if root
        .attribute("unit")
        .is_some_and(|unit| unit != "millimeter")
    {
        return Err(Failure::InvalidInput);
    }
    let [resources, build] = two_children(root)?;
    element(resources, "resources", &[])?;
    element(build, "build", &[])?;
    write!(
        output,
        r#"<model xmlns="{CORE}" unit="millimeter"><resources>"#
    )
    .or(Err(Failure::DiskFull))?;
    let objects = resources
        .children()
        .filter(Node::is_element)
        .map(|node| object(node, output))
        .collect::<Result<Vec<_>, _>>()?;
    let ids: BTreeSet<_> = objects.iter().copied().collect();
    if ids.is_empty() || ids.len() != objects.len() {
        return Err(Failure::InvalidInput);
    }
    let mut placed = BTreeSet::new();
    literal(output, "</resources><build>")?;
    for item in build.children().filter(Node::is_element) {
        let id = write_item(item, output)?;
        if !ids.contains(&id) {
            return Err(Failure::InvalidInput);
        }
        placed.insert(id);
    }
    // Orca can otherwise supply default instances for unused resources.
    if placed != ids {
        return Err(Failure::InvalidInput);
    }
    literal(output, "</build></model>")
}

fn object(node: Node<'_, '_>, output: &mut impl Write) -> Result<u32, Failure> {
    element(node, "object", &["id", "type"])?;
    if node.attribute("type").is_some_and(|kind| kind != "model") {
        return Err(Failure::InvalidInput);
    }
    let id = index(node, "id")?;
    let mut body = node.children().filter(Node::is_element);
    let mesh = body.next().ok_or(Failure::InvalidInput)?;
    element(mesh, "mesh", &[])?;
    if id == 0 || body.next().is_some() {
        return Err(Failure::InvalidInput);
    }
    write!(output, r#"<object id="{id}" type="model"><mesh>"#).or(Err(Failure::DiskFull))?;
    write_mesh(mesh, output)?;
    literal(output, "</mesh></object>")?;
    Ok(id)
}

fn write_mesh(mesh: Node<'_, '_>, output: &mut impl Write) -> Result<(), Failure> {
    let [vertices, triangles] = two_children(mesh)?;
    let vertex_count = write_vertices(vertices, output)?;
    write_triangles(triangles, vertex_count, output)
}

fn write_vertices(vertices: Node<'_, '_>, output: &mut impl Write) -> Result<u32, Failure> {
    element(vertices, "vertices", &[])?;
    literal(output, "<vertices>")?;
    let mut vertex_count = 0;
    for vertex in vertices.children().filter(Node::is_element) {
        vertex_count += 1;
        leaf(vertex, "vertex", &["x", "y", "z"])?;
        let x = coordinate_attribute(vertex, "x")?;
        let y = coordinate_attribute(vertex, "y")?;
        let z = coordinate_attribute(vertex, "z")?;
        write!(output, r#"<vertex x="{x}" y="{y}" z="{z}"/>"#).or(Err(Failure::DiskFull))?;
    }
    literal(output, "</vertices>")?;
    Ok(vertex_count)
}

fn write_triangles(
    triangles: Node<'_, '_>,
    vertex_count: u32,
    output: &mut impl Write,
) -> Result<(), Failure> {
    element(triangles, "triangles", &[])?;
    literal(output, "<triangles>")?;
    let mut triangles = triangles.children().filter(Node::is_element).peekable();
    if triangles.peek().is_none() {
        return Err(Failure::InvalidInput);
    }
    for triangle in triangles {
        let [a, b, c] = triangle_indices(triangle, vertex_count)?;
        write!(output, r#"<triangle v1="{a}" v2="{b}" v3="{c}"/>"#).or(Err(Failure::DiskFull))?;
    }
    literal(output, "</triangles>")
}

fn triangle_indices(triangle: Node<'_, '_>, vertex_count: u32) -> Result<[u32; 3], Failure> {
    leaf(triangle, "triangle", &["v1", "v2", "v3"])?;
    let [a, b, c] = [
        index(triangle, "v1")?,
        index(triangle, "v2")?,
        index(triangle, "v3")?,
    ];
    if [a, b, c].into_iter().any(|index| index >= vertex_count) || a == b || b == c || a == c {
        return Err(Failure::InvalidInput);
    }
    Ok([a, b, c])
}

fn write_item(node: Node<'_, '_>, output: &mut impl Write) -> Result<u32, Failure> {
    leaf(node, "item", &["objectid", "transform"])?;
    let id = index(node, "objectid")?;
    write!(output, r#"<item objectid="{id}""#).or(Err(Failure::DiskFull))?;
    if let Some(transform) = node.attribute("transform") {
        literal(output, " transform=\"")?;
        let mut numbers = transform.split_ascii_whitespace();
        for index in 0..12 {
            if index != 0 {
                literal(output, " ")?;
            }
            let value = coordinate(numbers.next().ok_or(Failure::InvalidInput)?)?;
            write!(output, "{value}").or(Err(Failure::DiskFull))?;
        }
        if numbers.next().is_some() {
            return Err(Failure::InvalidInput);
        }
        literal(output, "\"")?;
    }
    literal(output, "/>")?;
    Ok(id)
}

fn literal(output: &mut impl Write, text: &str) -> Result<(), Failure> {
    output.write_all(text.as_bytes()).or(Err(Failure::DiskFull))
}

fn coordinate_attribute(node: Node<'_, '_>, key: &str) -> Result<f64, Failure> {
    coordinate(node.attribute(key).ok_or(Failure::InvalidInput)?)
}

fn coordinate(text: &str) -> Result<f64, Failure> {
    let value: f64 = text.parse().or(Err(Failure::InvalidInput))?;
    if value == 0.0 || (SMALLEST_NONZERO..=COORDINATE_LIMIT).contains(&value.abs()) {
        Ok(value)
    } else {
        Err(Failure::InvalidInput)
    }
}

fn index(node: Node<'_, '_>, key: &str) -> Result<u32, Failure> {
    node.attribute(key)
        .ok_or(Failure::InvalidInput)?
        .parse()
        .or(Err(Failure::InvalidInput))
}

fn two_children<'a, 'i>(node: Node<'a, 'i>) -> Result<[Node<'a, 'i>; 2], Failure> {
    let mut children = node.children().filter(Node::is_element);
    match (children.next(), children.next(), children.next()) {
        (Some(first), Some(second), None) => Ok([first, second]),
        _ => Err(Failure::InvalidInput),
    }
}

fn element(node: Node<'_, '_>, name: &str, attrs: &[&str]) -> Result<(), Failure> {
    super::element(node, CORE, name, attrs)
}

fn leaf(node: Node<'_, '_>, name: &str, attrs: &[&str]) -> Result<(), Failure> {
    element(node, name, attrs)?;
    if node.children().any(|child| child.is_element()) {
        Err(Failure::InvalidInput)
    } else {
        Ok(())
    }
}
