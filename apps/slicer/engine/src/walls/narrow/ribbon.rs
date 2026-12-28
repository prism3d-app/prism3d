//! Constant-width bands use concentric offsets. This retains mitres and
//! joins opposite passes around the free end of a rib without a seam.

use super::super::packing::Pack;
use super::{
    Budget, Candidate, Microns, Path, Point, Region, Role, WallError, WallSettings, polygon, trace,
};
use num_traits::ToPrimitive;

// A band between walls, or around a sloped shell, can be too narrow
// to hatch across. Reuse the bead fitting, not a synthetic wall layer.
// A wider or irregular area still needs ordinary solid fill.
pub(crate) fn strip(
    region: &Region,
    role: Role,
    mut settings: WallSettings,
    layer: usize,
) -> Result<(Vec<super::Extrusion>, usize), WallError> {
    let mut budget = Budget {
        layer,
        ..Budget::default()
    };
    let mut paths = Vec::new();
    if let Some(band) = solid_band(region) {
        // Try up to 16 parallel passes for a ring left by a slope.
        settings.count = 8;
        tube(&band, 0, settings, &mut budget, &mut paths)?;
    }
    if paths.is_empty()
        && !region.fits(Microns(2 * settings.width.0))
        && region.fits(settings.minimum_line)
    {
        settings.count = 1;
        super::candidates(region.clone(), 0, settings, &mut budget, &mut paths)?;
    }
    if paths.iter().any(|p| p.change.is_some()) {
        return Ok((vec![], budget.work));
    }
    let mut lines = Vec::new();
    let accepted = vec![true; paths.len()];
    trace::emit(paths, accepted, &mut lines);
    for line in &mut lines {
        line.role = role;
    }
    Ok((lines, budget.work))
}

// Intersecting successive interiors can leave tiny bevels. Growing
// these back to the shell can magnify them into spurious mitres.
fn solid_band(region: &Region) -> Option<Region> {
    let [opening] = region.holes.as_slice() else {
        return None;
    };
    let mut hole = opening.clone();
    hole.dedup_by(|a, b| a.x.0.abs_diff(b.x.0) <= 2 && a.y.0.abs_diff(b.y.0) <= 2);
    (hole.len() >= 3).then(|| Region {
        boundary: region.boundary.clone(),
        holes: vec![hole],
    })
}

// With rounded input a uniform strip can lose most of its last inset.
// One constant-width ridge still allows paired passes around both ends.
pub(super) fn straight(spans: &[super::axis::Span]) -> Option<(Microns, Option<Vec<Point>>)> {
    let [span] = spans else { return None };
    (span.count >= 2 && span.opposing).then(|| (span.width, Some(vec![span.from, span.to])))
}

pub(super) fn centre(feature: &Region, spine: &[Region]) -> Option<Vec<Point>> {
    let [ridge] = spine else {
        return None;
    };
    (feature.holes.is_empty() && feature.boundary.len() <= 6)
        .then(|| super::centre_line(ridge.boundary.clone()))
}

pub(super) fn perimeter(ring: &[Point]) -> f64 {
    ring.iter()
        .zip(ring.iter().cycle().skip(1))
        .map(|(a, b)| (f64::from(a.x.0 - b.x.0).powi(2) + f64::from(a.y.0 - b.y.0).powi(2)).sqrt())
        .sum()
}

// When the last inset is a single grid cell its orientation is lost.
// A compact polygon circumscribing a disc of diameter D has area
// D * perimeter / 4. Require a nominal bead plus a feature of room and
// corners within the regular mitre limit, so this can't swallow a fin.
pub(in crate::walls) fn compact(
    region: &Region,
    thickness: Microns,
    settings: WallSettings,
) -> bool {
    let ring = &region.boundary;
    if !region.holes.is_empty() || thickness.0 < settings.width.0 + settings.minimum_feature.0 {
        return false;
    }
    let diameter = f64::from(thickness.0);
    let expected = 4. * trace::area(region) / perimeter(ring);
    (diameter - expected).abs() <= 2.
        && (0..ring.len()).all(|i| {
            let (a, b, c) = (
                ring[i],
                ring[(i + 1) % ring.len()],
                ring[(i + 2) % ring.len()],
            );
            let (x, y) = (f64::from(a.x.0 - b.x.0), f64::from(a.y.0 - b.y.0));
            let (u, v) = (f64::from(c.x.0 - b.x.0), f64::from(c.y.0 - b.y.0));
            let cross = y * u - x * v;
            cross >= 0. && x * u + y * v <= cross + 2. * (x.hypot(y) + u.hypot(v))
        })
}

fn line(
    island: usize,
    at: Point,
    path: Path,
    width: Microns,
    settings: WallSettings,
    outer: bool,
) -> Candidate {
    let mut candidate = Candidate::line(island, at, path, width, settings);
    if !outer && let Some(line) = &mut candidate.stroke {
        line.role = Role::InnerWall;
    }
    candidate
}

// A uniform tube's area is thickness times mean perimeter. Verify both
// offsets: dilation closes slots in the opening, hiding inward fins;
// erosion similarly hides projections on the exterior.
pub(super) fn tube(
    feature: &Region,
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<bool, WallError> {
    let [hole] = feature.holes.as_slice() else {
        return Ok(false);
    };
    let p = perimeter(hole) + perimeter(&feature.boundary);
    let area = trace::area(feature);
    let thickness = Microns((2. * area / p).round().to_i32().ok_or(WallError::Limit)?);
    let shell = Region {
        boundary: feature.boundary.clone(),
        holes: vec![],
    };
    let void = Region {
        boundary: hole.iter().rev().copied().collect(),
        holes: vec![],
    };
    let minimum = settings.minimum_feature;
    if !matches_offset(&void, &shell, thickness, p, minimum, budget)?
        || !matches_offset(&shell, &void, Microns(-thickness.0), p, minimum, budget)?
    {
        return Ok(false);
    }
    if thickness < settings.minimum_line {
        let Some(path) = widened(void, p, settings, budget)? else {
            return Ok(false);
        };
        out.push(Candidate::line(
            island,
            shell.boundary[0],
            path,
            thickness,
            settings,
        ));
        return Ok(true);
    }
    concentric(&shell, thickness, island, settings, budget, out)
}

fn concentric(
    shell: &Region,
    thickness: Microns,
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<bool, WallError> {
    let pack = Pack::new(thickness, settings.lines(thickness), settings);
    if pack.thickness != thickness.0 {
        return Ok(false);
    }
    let mut paths = vec![];
    for i in 0..pack.count {
        let (width, offset) = pack.line(i);
        let mut contour = polygon::offset(
            std::slice::from_ref(shell),
            Microns(-(thickness.0 + offset + 1) / 2),
        );
        budget.work(&contour)?;
        if contour.len() != 1 {
            return Ok(false);
        }
        let mut points = contour.swap_remove(0).boundary;
        if 2 * i >= pack.count {
            points[1..].reverse();
        }
        paths.push(line(
            island,
            shell.boundary[0],
            Path::Closed(points),
            width,
            settings,
            i == 0 || i + 1 == pack.count,
        ));
    }
    out.extend(paths);
    Ok(true)
}

// Widen a uniform shell away from its opening. Verify that even the
// outside of the wider bead hasn't bridged a slot on the exterior.
fn widened(
    void: Region,
    perimeter_sum: f64,
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<Option<Path>, WallError> {
    let radius = (settings.minimum_line.0 + 1) / 2 + super::HOLE_CLEARANCE.0;
    let outside = polygon::offset(std::slice::from_ref(&void), Microns(2 * radius));
    budget.work(&outside)?;
    let [outside] = outside.as_slice() else {
        return Ok(None);
    };
    if !matches_offset(
        outside,
        &void,
        Microns(-2 * radius),
        perimeter_sum,
        settings.minimum_feature,
        budget,
    )? {
        return Ok(None);
    }
    let mut path = polygon::offset(&[void], Microns(radius));
    budget.work(&path)?;
    Ok((path.len() == 1).then(|| Path::Closed(path.swap_remove(0).boundary)))
}

fn matches_offset(
    source: &Region,
    expected: &Region,
    by: Microns,
    perimeter_sum: f64,
    minimum: Microns,
    budget: &mut Budget,
) -> Result<bool, WallError> {
    let actual = polygon::offset(std::slice::from_ref(source), by);
    budget.work(&actual)?;
    let excess = polygon::difference(&actual, std::slice::from_ref(expected));
    let missing = polygon::difference(std::slice::from_ref(expected), &actual);
    budget.work(&excess)?;
    budget.work(&missing)?;
    let mut differences = excess.iter().chain(&missing);
    // The average tolerance accounts for rounding on both sides.
    // It must never hide a local fin or slot on a long perimeter.
    Ok(
        differences.clone().map(trace::area).sum::<f64>() <= perimeter_sum
            && !differences.any(|r| r.fits(minimum)),
    )
}

pub(super) fn passes(
    feature: &Region,
    (thickness, centre): (Microns, Option<Vec<Point>>),
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<bool, WallError> {
    let count = settings.lines(thickness);
    if count == 1 {
        let Some(points) = centre else {
            return Ok(false);
        };
        out.push(Candidate::line(
            island,
            feature.boundary[0],
            Path::Open(points),
            thickness,
            settings,
        ));
        return Ok(true);
    }
    let pack = Pack::new(thickness, count, settings);
    if pack.thickness != thickness.0 {
        return Ok(false);
    }
    if pack.count % 2 == 1 && centre.is_none() {
        return Ok(false);
    }
    let at = feature.boundary[0];
    for i in 0..pack.count / 2 {
        let (width, offset) = pack.line(i);
        let contours = polygon::offset(
            std::slice::from_ref(feature),
            Microns(-(thickness.0 + offset + 1) / 2),
        );
        budget.work(&contours)?;
        let rings = contours
            .into_iter()
            .flat_map(|r| std::iter::once(r.boundary).chain(r.holes));
        out.extend(
            rings.map(|points| line(island, at, Path::Closed(points), width, settings, i == 0)),
        );
    }
    if let Some(points) = centre
        && pack.count % 2 == 1
    {
        out.push(line(
            island,
            at,
            Path::Open(points),
            pack.line(pack.count / 2).0,
            settings,
            false,
        ));
    }
    Ok(true)
}
