//! Constant-width bands use concentric offsets. This retains mitres and
//! joins opposite passes around the free end of a rib without a seam.

use super::super::packing::Pack;
use super::{
    Budget, Candidate, Microns, Path, Point, Region, Role, WallError, WallSettings, polygon, trace,
};
use num_traits::ToPrimitive;

// The tube check already ruled out a uniform shell. A variable annulus
// must not be accepted again on the strength of its mean width.
// Avoid a binary search of full-contour offsets on a noisy scan.
pub(super) fn needs_local_widths(feature: &Region, settings: WallSettings) -> bool {
    feature.holes.len() == 1 && feature.fits(settings.minimum_line)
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

// A uniform tube's area is thickness times mean perimeter. Verify the
// estimate by growing the opening back out: the mean alone would hide
// a local thick section or an additional branch.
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
    if thickness < settings.minimum_line {
        return Ok(false);
    }
    let shell = Region {
        boundary: feature.boundary.clone(),
        holes: vec![],
    };
    if !reconstructs(&shell, hole, thickness, p, settings.minimum_feature, budget)? {
        return Ok(false);
    }
    let pack = Pack::new(thickness, settings.lines(thickness), settings);
    if pack.thickness != thickness.0 {
        return Ok(false);
    }
    let mut paths = vec![];
    for i in 0..pack.count {
        let (width, offset) = pack.line(i);
        let mut contour = polygon::offset(
            std::slice::from_ref(&shell),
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

fn reconstructs(
    shell: &Region,
    hole: &[Point],
    thickness: Microns,
    perimeter_sum: f64,
    minimum: Microns,
    budget: &mut Budget,
) -> Result<bool, WallError> {
    let void = Region {
        boundary: hole.iter().rev().copied().collect(),
        holes: vec![],
    };
    let grown = polygon::offset(&[void], thickness);
    budget.work(&grown)?;
    let excess = polygon::difference(&grown, std::slice::from_ref(shell));
    let missing = polygon::difference(std::slice::from_ref(shell), &grown);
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
    let pack = Pack::new(thickness, settings.lines(thickness), settings);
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
