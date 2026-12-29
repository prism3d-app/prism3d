import { filamentBrand, workshopBrand, workspaceBrand } from "../../../../shared/web/src/product-brand";

export const products = {
  workshop: { name: workshopBrand, installation: "this workshop", admin: "the workshop Admin" },
  filament: { name: filamentBrand, installation: "Filament", admin: "a Filament Admin" },
  workspace: { name: workspaceBrand, installation: "Workspace", admin: "a Workspace Admin" },
};

export type Product = keyof typeof products;

export function signInProduct(value: string | undefined): Product {
  return value === "filament" || value === "workspace" ? value : "workshop";
}
