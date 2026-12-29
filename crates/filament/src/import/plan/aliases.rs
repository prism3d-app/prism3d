//! Product and shade spellings specific to spool file imports.
//! Only list a product family or shade pair when the maker's data supports it.

use crate::catalog::matching::product_key;

pub(super) struct Alias {
    pub source_brand: &'static str,
    /// Normalized with `product_key`, which sorts words independently of the file's order.
    pub source_products: &'static [&'static str],
    pub catalog_brand: &'static str,
    pub catalog_product: &'static str,
    pub shade: Shade,
}

pub(super) enum Shade {
    Same,
    Prefix(&'static str),
    Suffix(&'static str),
    /// Only this imported shade is covered, not the rest of the source product.
    Rename(&'static str, &'static str),
}

impl Shade {
    pub fn catalog_name(&self, text: &str) -> Option<String> {
        match self {
            Self::Rename(source, catalog) => {
                (product_key(text) == *source).then(|| (*catalog).into())
            }
            Self::Same | Self::Prefix(_) | Self::Suffix(_) => Some(self.key(text)),
        }
    }

    pub fn key(&self, text: &str) -> String {
        let text = text.trim().to_ascii_lowercase();
        product_key(match self {
            Self::Prefix(prefix) => text.strip_prefix(prefix).unwrap_or(&text),
            Self::Suffix(suffix) => text.strip_suffix(suffix).unwrap_or(&text),
            Self::Same | Self::Rename(..) => &text,
        })
    }
}

pub(super) const ALIASES: &[Alias] = &[
    Alias {
        source_brand: "bambulab",
        source_products: &["pla support", "for pla support"],
        catalog_brand: "Bambu Lab",
        catalog_product: "Support for PLA",
        shade: Shade::Prefix("support for pla "),
    },
    // The catalog's PETG row carries the maker's 300 mm/s formula, unlike PETG Basic.
    // https://wiki.overture3d.com/en/Filament/CheatSheet#h-petg
    Alias {
        source_brand: "overture",
        source_products: &["high petg speed"],
        catalog_brand: "Overture",
        catalog_product: "PETG",
        shade: Shade::Same,
    },
    // https://overture3d.com/products/overture-pla-professional-3d-printer-filament-1-75mm
    Alias {
        source_brand: "overture",
        source_products: &["basic pla plus pro", "pla plus", "pla pro", "pla plus pro"],
        catalog_brand: "Overture",
        catalog_product: "PLA Professional",
        shade: Shade::Same,
    },
    Alias {
        source_brand: "polarfilament",
        source_products: &["pha"],
        catalog_brand: "Polar Filament",
        catalog_product: "Biodegradable PHA",
        shade: Shade::Same,
    },
    // https://shop.polymaker.com/products/translucent-pla
    Alias {
        source_brand: "polymaker",
        source_products: &["pla translucent", "panchroma pla translucent"],
        catalog_brand: "Panchroma",
        catalog_product: "Translucent PLA",
        shade: Shade::Prefix("translucent "),
    },
    // The export source groups this particular shade under Starlight, but both
    // listings identify it as CA02044. Other shades aren't covered by this correction.
    // https://3dfilamentprofiles.com/filament/details/13529
    // https://shop.polymaker.com/products/celestial-pla?variant=44835191193657
    Alias {
        source_brand: "polymaker",
        source_products: &["panchroma pla starlight"],
        catalog_brand: "Polymaker",
        catalog_product: "Panchroma PLA",
        shade: Shade::Rename("celestial white", "celestial white"),
    },
    Alias {
        source_brand: "sirayatech",
        source_products: &["asa gf"],
        catalog_brand: "Siraya Tech",
        catalog_product: "Fibreheart ASA-GF",
        shade: Shade::Same,
    },
    // The 70A–95A range is one foaming product, not the non-foaming PEBA grades.
    // https://siraya.tech/products/siraya-tech-rebound-peba-air-70a-95a-foamed-elastic-filament
    Alias {
        source_brand: "sirayatech",
        source_products: &["air peba"],
        catalog_brand: "Siraya Tech",
        catalog_product: "Rebound PEBA Air 95A",
        shade: Shade::Same,
    },
    // https://ninjatek.com/shop/ninjaflex/
    Alias {
        source_brand: "ninjatek",
        source_products: &["85a tpu"],
        catalog_brand: "NinjaTek",
        catalog_product: "NinjaFlex TPU",
        shade: Shade::Rename("flamingo", "flamingo pink"),
    },
    Alias {
        source_brand: "ninjatek",
        source_products: &["85a tpu"],
        catalog_brand: "NinjaTek",
        catalog_product: "NinjaFlex TPU",
        shade: Shade::Same,
    },
    // https://wiki.snapmaker.com/en/FAQ/Modules_Accessories_Materials/Filament
    Alias {
        source_brand: "snapmaker",
        source_products: &["high pla speed"],
        catalog_brand: "Snapmaker",
        catalog_product: "SnapSpeed PLA",
        shade: Shade::Same,
    },
    // https://blog.prusa3d.com/weve-launched-four-new-recycled-pla-filaments-with-biobased-pigments_85991
    Alias {
        source_brand: "prusament",
        source_products: &["pla recycled", "pla rpla"],
        catalog_brand: "Prusament",
        catalog_product: "rPLA",
        shade: Shade::Suffix(" pigment"),
    },
    // https://help.prusa3d.com/article/prusament-woodfill_1049459
    Alias {
        source_brand: "prusament",
        source_products: &["pla wood"],
        catalog_brand: "Prusament",
        catalog_product: "PLA Woodfill",
        shade: Shade::Same,
    },
    // The maker names this shade only under PC Blend, not the carbon fiber line.
    // https://www.prusa3d.com/product/prusament-pc-blend-prusa-pro-green-970g
    Alias {
        source_brand: "prusament",
        source_products: &["pc tough"],
        catalog_brand: "Prusament",
        catalog_product: "PC Blend",
        shade: Shade::Rename("gray urban", "gray urban"),
    },
    // https://blog.prusa3d.com/prusament-petg-ultraglow-green-the-brightest-glowing-filament-on-the-market
    Alias {
        source_brand: "prusament",
        source_products: &["glow petg"],
        catalog_brand: "Prusament",
        catalog_product: "PETG",
        shade: Shade::Rename("green ultraglow", "green ultraglow"),
    },
    // Prusament standard PETG Jet Black, not the V0 filament with the same shade name.
    // https://www.prusa3d.com/category/prusament-petg
    Alias {
        source_brand: "prusa",
        source_products: &["basic petg"],
        catalog_brand: "Prusament",
        catalog_product: "PETG",
        shade: Shade::Rename("black jet", "black jet"),
    },
    // https://www.esun3d.com/epa-cf-product
    Alias {
        source_brand: "esun",
        source_products: &["cf nylon pa"],
        catalog_brand: "eSUN",
        catalog_product: "PA-CF",
        shade: Shade::Same,
    },
    // https://www.isanmate.com/product-category/3d_filaments/asa-filament
    Alias {
        source_brand: "isanmate",
        source_products: &["asa basic"],
        catalog_brand: "iSANMATE",
        catalog_product: "ASA",
        shade: Shade::Same,
    },
    // https://www.geeetech.com/geeetech-silk-silver-pla-metallic-175mm-1kgroll-p-1138.html
    Alias {
        source_brand: "geeetech",
        source_products: &["pla silk"],
        catalog_brand: "Geeetech",
        catalog_product: "Silk PLA",
        shade: Shade::Rename("silver", "metallic silver"),
    },
    // https://www.amolen.com/products/pla-glow
    Alias {
        source_brand: "amolen",
        source_products: &["glow pla"],
        catalog_brand: "Amolen",
        catalog_product: "Glow PLA",
        shade: Shade::Rename("dark green in the", "green"),
    },
    // The catalog spreads the maker's Wood PLA shades across PLA and Matte PLA.
    // https://3dfilamentprofiles.com/filaments/ovv3d/pla/wood
    Alias {
        source_brand: "ovv3d",
        source_products: &["pla wood"],
        catalog_brand: "OVV3D",
        catalog_product: "PLA",
        shade: Shade::Rename("black walnut", "walnut wood"),
    },
    Alias {
        source_brand: "ovv3d",
        source_products: &["pla wood"],
        catalog_brand: "OVV3D",
        catalog_product: "Matte PLA",
        shade: Shade::Rename("cherry wood", "cherry wood"),
    },
    Alias {
        source_brand: "ovv3d",
        source_products: &["pla wood"],
        catalog_brand: "OVV3D",
        catalog_product: "Matte PLA",
        shade: Shade::Rename("oakwood", "oak wood"),
    },
];
