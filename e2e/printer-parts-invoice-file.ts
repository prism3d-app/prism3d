// Fictional Bambu US text runs. No contacts, addresses, or real order references.
const lines = [
  "Items",
  "Qty",
  "Price(excl.tax)",
  "PLA Basic",
  "SKU: A00-R0-1.75-1000-SPLFREE",
  "Variant: Red (10200) / Refill / 1kg",
  "1",
  "$14.99",
  "$0.90",
  "$14.99",
  "Hardened Steel Nozzle",
  "SKU: NOZZLE-FIXTURE",
  "Variant: 0.4mm",
  "3",
  "$14.99",
  "$2.70",
  "$44.97",
  "Lubricant Grease 3-pack",
  "SKU: GREASE-FIXTURE",
  "2",
  "$3.25",
  "$0.39",
  "$6.50",
  "Shipping fee",
  "SKU: FEE-FIXTURE",
  "1",
  "$9.00",
  "$0.54",
  "$9.00",
  "INVOICE",
  "Bambu Lab US",
  "BAMBULAB USA INC",
  "us.store.bambulab.com",
];

export function printerPartsInvoice(order: string) {
  const text = [...lines, "Order Number:", order, "Invoice Date: 2026-12-14", "Items Subtotal", "$75.46"];
  const content = text
    .map((run, index) => `BT /F1 8 Tf 40 ${820 - 10 * index} Td (${run.replace(/[\\()]/g, "\\$&")}) Tj ET\n`)
    .join("");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
  ];
  const offsets = ["0000000000 65535 f \n"];
  let file = "%PDF-1.7\n";
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(Buffer.byteLength(file)).padStart(10, "0")} 00000 n \n`);
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(file);
  file += `xref\n0 6\n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { name: "parts-invoice.pdf", mimeType: "application/pdf", buffer: Buffer.from(file) };
}
