//! In a frame attached to a segment, a candidate centre is (x,y(x)),
//! radius y(x). In a frame attached to two endpoints, y is constant
//! and the squared radius is x²+y². Thus every clearance test reduces
//! to sign changes of linear or quadratic polynomials.

use super::{Chord, Edge, V};

#[derive(Clone, Copy)]
struct Poly(f64, f64, f64);

impl Poly {
    fn value(self, x: f64) -> f64 {
        (self.0 * x + self.1) * x + self.2
    }
    fn roots(self, mut add: impl FnMut(f64)) {
        let Self(a, b, c) = self;
        if a == 0. {
            if b != 0. {
                add(-c / b);
            }
            return;
        }
        let disc = b * b - 4. * a * c;
        if disc > 0. {
            let q = -0.5 * (b + disc.sqrt().copysign(b));
            add(q / a);
            add(c / q);
        }
    }
}

#[derive(Clone, Copy)]
struct Range {
    lo: f64,
    hi: f64,
}
impl Range {
    fn linear(&mut self, base: f64, slope: f64, min: f64, max: f64) {
        if slope == 0. {
            if base < min || base > max {
                self.hi = self.lo;
            }
            return;
        }
        let (a, b) = ((min - base) / slope, (max - base) / slope);
        self.lo = self.lo.max(a.min(b));
        self.hi = self.hi.min(a.max(b));
    }
}

pub(super) struct Arc {
    o: V,
    u: V,
    n: V,
    y: Poly,
    interval: Range,
    first: Edge,
    second: Edge,
    points: bool,
    curved: bool,
}

impl Arc {
    fn adjacent(a: Edge, b: Edge) -> bool {
        a.a == b.b || a.b == b.a
    }

    pub(super) fn lines(a: Edge, b: Edge, limit: f64, tips: bool) -> Option<Self> {
        if a.a == b.a || a.b == b.b {
            return None;
        }
        // Only an acute convex point can project beyond a clipped
        // 90-degree mitre. Other adjacent pairs are just corners.
        if Self::adjacent(a, b) && (!tips || a.dir.dot(b.dir) >= 0.) {
            return None;
        }
        let u = a.dir;
        let n = u.left();
        let m = b.dir.left();
        let divisor = 1. - n.dot(m);
        if divisor <= 0. {
            return None;
        }
        let slope = u.dot(m) / divisor;
        let base = (a.a - b.a).dot(m) / divisor;
        let mut interval = Range { lo: 0., hi: a.len };
        interval.linear(base, slope, 0., limit);
        interval.linear(
            (a.a - b.a + n * base).dot(b.dir),
            (u + n * slope).dot(b.dir),
            0.,
            b.len,
        );
        (interval.lo < interval.hi).then_some(Self {
            o: a.a,
            u,
            n,
            y: Poly(0., slope, base),
            interval,
            first: a,
            second: b,
            points: false,
            curved: false,
        })
    }
    pub(super) fn parabola(a: Edge, b: Edge, limit: f64) -> Option<Self> {
        if a.a == b.a || a.b == b.a {
            return None;
        }
        let u = a.dir;
        let n = u.left();
        let offset = (b.a - a.a).dot(u);
        let h = (b.a - a.a).dot(n);
        if h <= 0. || h > 2. * limit {
            return None;
        }
        let extent = (h * (2. * limit - h)).sqrt();
        let interval = Range {
            lo: (-offset).max(-extent),
            hi: (a.len - offset).min(extent),
        };
        (interval.lo < interval.hi).then_some(Self {
            o: a.a + u * offset,
            u,
            n,
            y: Poly(0.5 / h, 0., 0.5 * h),
            interval,
            first: a,
            second: b,
            points: false,
            curved: true,
        })
    }
    pub(super) fn points(a: Edge, b: Edge, limit: f64) -> Option<Self> {
        let d = b.a - a.a;
        let len = d.norm2().sqrt();
        if len == 0. || len >= 2. * limit {
            return None;
        }
        let n = d * (1. / len);
        let u = n.left();
        let h = 0.5 * len;
        let extent = (limit * limit - h * h).sqrt();
        let mut interval = Range {
            lo: -extent,
            hi: extent,
        };
        for e in [a, b] {
            let v = a.a - e.a + n * h;
            interval.linear(v.dot(e.prev), u.dot(e.prev), 0., f64::INFINITY);
            interval.linear(v.dot(e.dir), u.dot(e.dir), f64::NEG_INFINITY, 0.);
            for p in e.flank.into_iter().filter(|p| *p != a.a && *p != b.a) {
                let z = p - a.a;
                interval.linear(
                    z.norm2() - len * n.dot(z),
                    -2. * u.dot(z),
                    0.,
                    f64::INFINITY,
                );
            }
            if interval.lo >= interval.hi {
                return None;
            }
        }
        (interval.lo < interval.hi).then_some(Self {
            o: a.a,
            u,
            n,
            y: Poly(0., 0., h),
            interval,
            first: a,
            second: b,
            points: true,
            curved: false,
        })
    }
    fn center(&self, t: f64) -> V {
        self.o + self.u * t + self.n * self.y.value(t)
    }
    fn radius2(&self, t: f64) -> f64 {
        self.y.value(t).powi(2) + if self.points { t * t } else { 0. }
    }
    pub(super) fn incident(&self, e: Edge) -> bool {
        let touches = |site: Edge, point: bool| {
            if point {
                e.a == site.a || e.b == site.a
            } else {
                e.a == site.a && e.b == site.b
            }
        };
        touches(self.first, self.points) || touches(self.second, self.curved || self.points)
    }
    fn check(&self, p: V, r2: f64, e: Edge) -> bool {
        self.incident(e) || e.distance2(p) >= r2
    }
    fn contact(&self, e: Edge, mut add: impl FnMut(f64)) {
        let Poly(a, b, c) = self.y;
        let normal = e.dir.left();
        let (m, k, d) = (
            self.n.dot(normal),
            self.u.dot(normal),
            (self.o - e.a).dot(normal),
        );
        if self.points {
            let h = d + m * c;
            Poly(k * k - 1., 2. * k * h, h * h - c * c).roots(&mut add);
        } else {
            for s in [m - 1., m + 1.] {
                Poly(s * a, k + s * b, d + s * c).roots(&mut add);
            }
        }
        for point in [e.a, e.b] {
            let v = point - self.o;
            let y = v.dot(self.n);
            let x = v.dot(self.u);
            let k = if self.points { 0. } else { 1. };
            Poly(k - 2. * y * a, -2. * (x + y * b), v.norm2() - 2. * y * c).roots(&mut add);
        }
    }
    fn in_sector(&self, p: V) -> bool {
        let e = self.second;
        !self.curved || ((p - e.a).dot(e.prev) >= 0. && (p - e.a).dot(e.dir) <= 0.)
    }
    pub(super) fn viable(&self) -> bool {
        if !self.curved {
            return true;
        }
        let Range { lo, hi } = self.interval;
        for dir in [self.second.prev, self.second.dir * (-1.)] {
            let k = self.n.dot(dir);
            let q = Poly(k * self.y.0, self.u.dot(dir), -k * self.y.2);
            if q.value(lo) < 0.
                && q.value(hi) < 0.
                && (q.0 >= 0. || q.value((-q.1 / (2. * q.0)).clamp(lo, hi)) < 0.)
            {
                return false;
            }
        }
        true
    }
    // A third point clips the perpendicular bisector to a half-line.
    // Clip by the vertices first, before computing any curved constraints.
    pub(super) fn prune(&mut self, edges: &[Edge], near: &[usize], work: &mut usize) -> bool {
        if !self.points {
            return true;
        }
        for &i in near {
            let p = edges[i].a;
            if p == self.first.a || p == self.second.a {
                continue;
            }
            *work += 1;
            let z = p - self.o;
            self.interval.linear(
                z.norm2() - 2. * self.y.2 * self.n.dot(z),
                -2. * self.u.dot(z),
                0.,
                f64::INFINITY,
            );
            if self.interval.lo >= self.interval.hi {
                return false;
            }
        }
        true
    }
    pub(super) fn envelope(&self) -> (V, f64, f64) {
        let Range { lo, hi } = self.interval;
        let mid = (lo + hi) * 0.5;
        let p = self.center(mid);
        let half = (hi - lo) * 0.5;
        let dy = half * ((2. * self.y.0 * mid + self.y.1).abs() + self.y.0 * half);
        let extent = (half * half + dy * dy).sqrt();
        let r = self.radius2(mid).sqrt();
        // The radius, like distance to any other site, is 1-Lipschitz.
        (
            p,
            (r - 2. * extent).max(0.).powi(2),
            (r + 2. * extent).powi(2),
        )
    }
    fn partition(&self, edges: &[Edge], near: &[usize], cuts: &mut Vec<f64>) {
        let Range { lo, hi } = self.interval;
        cuts.clear();
        let mut add = |x| {
            if x > lo && x < hi {
                cuts.push(x)
            }
        };
        if self.curved {
            for dir in [self.second.prev, self.second.dir] {
                let k = self.n.dot(dir);
                Poly(k * self.y.0, self.u.dot(dir), -k * self.y.2).roots(&mut add);
            }
        }
        for &i in near {
            let e = edges[i];
            if !self.incident(e) {
                self.contact(e, &mut add);
            }
        }
        cuts.push(lo);
        cuts.push(hi);
        cuts.sort_unstable_by(f64::total_cmp);
    }

    pub(super) fn trace(
        &self,
        edges: &[Edge],
        near: &[usize],
        cuts: &mut Vec<f64>,
        out: &mut Vec<Chord>,
        work: &mut usize,
    ) {
        self.partition(edges, near, cuts);
        *work += near.len();
        let mut from = None;
        for w in cuts.windows(2) {
            if *work > super::MAX_WORK {
                return;
            }
            if w[0] == w[1] {
                continue;
            }
            let t = (w[0] + w[1]) * 0.5;
            let p = self.center(t);
            let r2 = self.radius2(t);
            if self.in_sector(p)
                && near.iter().all(|&i| {
                    *work += 1;
                    self.check(p, r2, edges[i])
                })
            {
                from.get_or_insert(w[0]);
            } else if let Some(start) = from.take() {
                self.emit(start, w[0], out);
            }
        }
        if let Some(start) = from {
            self.emit(start, self.interval.hi, out);
        }
    }
    fn emit(&self, lo: f64, hi: f64, out: &mut Vec<Chord>) {
        let mid = 0.5 * (lo + hi);
        let a = self.center(lo);
        let b = self.center(hi);
        let start = self.radius2(lo).sqrt();
        let end = self.radius2(hi).sqrt();
        // A parabola has its greatest chord error in the middle. For
        // point-point contacts the radius is sqrt(h²+x²). Evaluate
        // the extremum of its difference from the linear interpolant.
        let mut split = (self.center(mid) - (a + b) * 0.5).norm2() > 25.;
        if self.points {
            let slope = (end - start) / (hi - lo);
            let x = (self.y.2 * slope / (1. - slope * slope).sqrt()).clamp(lo, hi);
            split |= start + (x - lo) * slope - self.radius2(x).sqrt() > 5.;
        }
        if split && lo < mid && mid < hi {
            self.emit(lo, mid, out);
            self.emit(mid, hi, out);
        } else if (a - b).norm2() >= 0.25 {
            let opposing_lines = !self.points && !self.curved;
            out.push(Chord {
                a,
                b,
                start,
                end,
                opposing_lines,
                tip: opposing_lines && Self::adjacent(self.first, self.second),
            });
        }
    }
}
