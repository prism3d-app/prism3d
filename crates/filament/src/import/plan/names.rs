//! Corroborate an import name with the maker's product and shade, or offer it for review.

use std::collections::BTreeSet;

use super::aliases::ALIASES;
use crate::catalog::matching::{CLOSE, brand_key, distance, product_key};
use crate::catalog::{Catalog, ColorChoice, Error, Named};

pub(super) struct AliasMatches {
    pub colors: Vec<ColorChoice>,
    pub product: Option<String>,
}

pub(super) fn alias_matches(catalog: &Catalog, input: Named<'_>) -> Result<AliasMatches, Error> {
    let brand = brand_key(input.brand);
    let product = product_key(&format!("{} {}", input.material, input.product));
    let alias = ALIASES.iter().find_map(|alias| {
        if alias.source_brand != brand || !alias.source_products.contains(&product.as_str()) {
            return None;
        }
        alias
            .shade
            .catalog_name(input.color)
            .map(|shade| (alias, shade))
    });
    let Some((alias, want_shade)) = alias else {
        return Ok(AliasMatches {
            colors: Vec::new(),
            product: None,
        });
    };
    let want_product = product_key(alias.catalog_product);
    let mut products = BTreeSet::new();
    let colors = catalog
        .brand_color_choices(alias.catalog_brand)?
        .into_iter()
        .filter(|color| product_key(&color.filament) == want_product)
        .filter(|color| {
            // Retain the recognized product even if this shade isn't sold in it.
            products.insert(color.filament_id.clone());
            let shade = alias.shade.key(color.color.as_deref().unwrap_or_default());
            !want_shade.is_empty() && shade == want_shade
        })
        .collect();
    let product = (products.len() == 1)
        .then(|| products.pop_first())
        .flatten();
    Ok(AliasMatches { colors, product })
}

/// Add review candidates the strict matcher may omit when the product or swatch differs.
/// Never auto-link from this rule: a maker can sell the same named shade in different finishes.
pub(super) fn include_same_shade(
    catalog: &Catalog,
    input: Named<'_>,
    suggested: &mut Vec<ColorChoice>,
) -> Result<(), Error> {
    let material = product_key(input.material);
    let shade = product_key(input.color);
    if material.is_empty() || shade.is_empty() || brand_key(input.brand).is_empty() {
        return Ok(());
    }
    let mut colors = catalog.brand_color_choices(input.brand)?;
    colors.retain(|color| {
        same_material_and_shade(color, &material, &shade)
            && !suggested.iter().any(|choice| choice.id == color.id)
    });
    colors.sort_by_key(|color| swatch_distance(input.hex, color.hex.as_deref()));
    suggested.extend(colors);
    Ok(())
}

fn same_material_and_shade(color: &ColorChoice, material: &str, shade: &str) -> bool {
    color.material.as_deref().map(product_key).as_deref() == Some(material)
        && color.color.as_deref().map(product_key).as_deref() == Some(shade)
}

fn swatch_distance(input: Option<&str>, catalog: Option<&str>) -> u32 {
    input
        .zip(catalog)
        .and_then(|(a, b)| distance(a, b))
        .unwrap_or(u32::MAX)
}

/// When an alias finds duplicate named shades of one product, prefer a uniquely supported
/// color only when every candidate has a swatch to compare. Missing swatches aren't evidence
/// against a candidate and equal or close alternatives are not ties we can safely break.
pub(super) fn unique_aliased_color(colors: &[ColorChoice], swatches: &[String]) -> Option<usize> {
    if let [only] = colors {
        // A verified shade can use a different measured RGB. For multiple swatches, still
        // require every one to agree so a genuinely multicolored spool stays in review.
        return (swatches.len() <= 1 || corroborated_swatch(only, swatches)).then_some(0);
    }
    if swatches.is_empty() || colors.iter().any(|color| color.hex.is_none()) {
        return None;
    }
    let mut agreeing = colors
        .iter()
        .enumerate()
        .filter_map(|(at, color)| corroborated_swatch(color, swatches).then_some(at));
    let first = agreeing.next()?;
    agreeing.next().is_none().then_some(first)
}

fn corroborated_swatch(color: &ColorChoice, swatches: &[String]) -> bool {
    swatches
        .iter()
        .all(|swatch| swatch_distance(Some(swatch), color.hex.as_deref()) < CLOSE)
}
