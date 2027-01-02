import { type DefaultTreeAdapterTypes, defaultTreeAdapter, parseFragment } from "parse5";
import { articles } from "./catalog.ts";

export const supportedPrintersId = "printers.supported";

function elements(parent: DefaultTreeAdapterTypes.ParentNode, tag: string) {
  return parent.childNodes.filter(
    (node): node is DefaultTreeAdapterTypes.Element => "tagName" in node && node.tagName === tag,
  );
}

function text(node: DefaultTreeAdapterTypes.Node): string {
  if (defaultTreeAdapter.isTextNode(node)) return node.value;
  return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}

function choicesByConnection(html: string) {
  const rows = elements(parseFragment(html), "table")
    .flatMap((table) => elements(table, "tbody"))
    .flatMap((body) => elements(body, "tr"))
    .map((row) => elements(row, "td").map((cell) => text(cell).trim()));

  return (connection: string) => {
    const matches = rows.filter(([label]) => label === connection);
    const choices = matches[0]?.[1];
    if (matches.length !== 1 || !choices) {
      throw new Error(`Expected one ${connection} choices cell in ${supportedPrintersId}`);
    }
    return choices;
  };
}

export function readPrinterModels() {
  const article = articles.find(({ id }) => id === supportedPrintersId);
  if (!article) throw new Error(`Missing Help article ${supportedPrintersId}`);
  const choices = choicesByConnection(article.html);

  return {
    bambu: choices("Bambu Lab").split(/,\s*/),
    prusa: choices("PrusaLink").split(/,\s*/),
  };
}
