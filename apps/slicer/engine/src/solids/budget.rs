//! Bound geometry work and retained storage separately for each fill stage.

#[cfg(test)]
mod tests;

use crate::cut::{EXTENT, Segment};
use crate::{Region, SolidError, polygon};

// Detailed sections can have many edges but little fill; broad flat faces
// have the opposite cost.
const MAX_WORK: usize = 256_000_000;
const MAX_VERTICES: usize = 16_000_000;
const MAX_LINES: usize = 2_000_000;

#[derive(Default)]
pub(crate) struct Budget {
    work: usize,
    vertices: usize,
    lines: usize,
}

impl Budget {
    // Even simple disjoint islands can cross a quadratic number of
    // edges on the next plane. Use the contour sweep before overlay.
    pub(super) fn bound(&mut self, a: &[Region], b: &[Region]) -> Result<(), SolidError> {
        if a.is_empty() || b.is_empty() {
            return Ok(());
        }
        let edges = a
            .iter()
            .chain(b)
            .flat_map(Region::rings)
            .flat_map(|ring| {
                ring.iter()
                    .zip(ring.iter().cycle().skip(1))
                    .map(|(&from, &to)| Segment { from, to })
            })
            .collect::<Vec<_>>();
        self.charge(edges.len())?;
        crate::join::bound_crossings(&edges)?;
        Ok(())
    }

    pub(crate) fn validate(&mut self, layer: usize, regions: &[Region]) -> Result<(), SolidError> {
        self.work(regions)?;
        let inside = |p: &crate::Point| {
            (-EXTENT..=EXTENT).contains(&p.x.0) && (-EXTENT..=EXTENT).contains(&p.y.0)
        };
        for (i, ring) in regions.iter().flat_map(|region| region.rings().enumerate()) {
            let signed = polygon::twice_area(ring);
            if signed == 0 || (signed > 0) != (i == 0) || !ring.iter().all(inside) {
                return Err(SolidError::InvalidRegion(layer));
            }
        }
        Ok(())
    }

    pub(crate) fn work(&mut self, regions: &[Region]) -> Result<(), SolidError> {
        let count = regions
            .iter()
            .flat_map(Region::rings)
            .map(Vec::len)
            .sum::<usize>();
        if count > 65_536 {
            return Err(SolidError::Limit);
        }
        self.charge(count)
    }

    pub(crate) fn charge(&mut self, count: usize) -> Result<(), SolidError> {
        self.work = self.work.checked_add(count).ok_or(SolidError::Limit)?;
        if self.work > MAX_WORK {
            return Err(SolidError::Limit);
        }
        Ok(())
    }

    pub(super) fn retain(&mut self, regions: &[Region]) -> Result<(), SolidError> {
        let before = self.work;
        self.work(regions)?;
        self.retain_points(self.work - before)
    }

    pub(crate) fn path(&mut self, points: usize) -> Result<(), SolidError> {
        self.lines += 1;
        if self.lines > MAX_LINES {
            return Err(SolidError::Limit);
        }
        self.retain_points(points)
    }

    fn retain_points(&mut self, count: usize) -> Result<(), SolidError> {
        self.vertices += count;
        if self.vertices > MAX_VERTICES {
            return Err(SolidError::Limit);
        }
        Ok(())
    }
}
