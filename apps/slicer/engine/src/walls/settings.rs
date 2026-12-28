use thiserror::Error;

use crate::Microns;

/// Validated nozzle and process settings for generating walls.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WallSettings {
    pub(super) width: Microns,
    pub(super) count: u8,
    pub(super) minimum_feature: Microns,
    pub(super) minimum_line: Microns,
}

/// The setting that prevents a consistent wall plan.
#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum WallSettingsError {
    /// Nozzle outside the supported range.
    #[error("invalid nozzle diameter")]
    Nozzle,
    /// Wall count outside the supported range.
    #[error("invalid wall count")]
    Count,
    /// Width is out of range or the thresholds are not ordered.
    #[error("invalid wall widths")]
    Widths,
}

impl WallSettings {
    /// Use 25% of the nozzle diameter for the smallest retained feature and
    /// 85% for the smallest line, rounded up to whole micrometres.
    ///
    /// # Errors
    ///
    /// Rejects unsupported nozzles, widths or wall counts.
    pub fn try_new(nozzle: Microns, width: Microns, count: u8) -> Result<Self, WallSettingsError> {
        if !(100..=2000).contains(&nozzle.0) {
            return Err(WallSettingsError::Nozzle);
        }
        if !(1..=32).contains(&count) {
            return Err(WallSettingsError::Count);
        }
        let minimum_feature = Microns((nozzle.0 * 25 + 99) / 100);
        let minimum_line = Microns((nozzle.0 * 85 + 99) / 100);
        Self {
            width,
            count,
            minimum_feature,
            minimum_line,
        }
        .with_thresholds(minimum_feature, minimum_line)
    }

    /// Override both process thresholds independently of the nozzle.
    ///
    /// # Errors
    ///
    /// Requires a positive feature size at most the minimum line width,
    /// itself at most the nominal width.
    pub fn with_thresholds(
        mut self,
        feature: Microns,
        line: Microns,
    ) -> Result<Self, WallSettingsError> {
        if feature.0 <= 0 || line < feature || line > self.width || self.width.0 > 4000 {
            return Err(WallSettingsError::Widths);
        }
        self.minimum_feature = feature;
        self.minimum_line = line;
        Ok(self)
    }
}
