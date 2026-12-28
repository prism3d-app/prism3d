import { parser, type QualifiedTag } from "sax";
import { ArchiveError } from "../archive";
import { FACE_VALUE_LENGTH, LimitError } from "./limit";

export type { QualifiedTag } from "sax";

/** Namespace prefixes can change on any element. Keep unqualified names as written. */
export function expandedName(namespace: string, local: string) {
  return namespace ? `{${namespace}}${local}` : local;
}

interface Reader {
  readonly faceTags?: boolean;
  open(tag: QualifiedTag, depth: number): void;
  close?(name: string): void;
  text?(value: string): void;
}

// Feed small chunks even if the ZIP stream supplies an entire model. This also bounds unfinished tags,
// including an opening tag with many tiny attributes that would evade a per-token limit.
const CHUNK = 8192;
const MAX_TAG = 32 * 1024;

function parse(path: string, work: () => void) {
  try {
    work();
  } catch (error) {
    if (error instanceof ArchiveError || error instanceof RangeError) throw error;
    throw new ArchiveError("damaged", path);
  }
}

export function xmlReader(path: string, reader: Reader) {
  const maxBufferLength = reader.faceTags ? FACE_VALUE_LENGTH + MAX_TAG : MAX_TAG;
  const xml = parser(true, { xmlns: true, strictEntities: true, maxTagDepth: 32, maxBufferLength });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending: string | null = null;
  const blocked = (): never => {
    throw new ArchiveError("unsafe", path);
  };
  const checkTag = () => {
    const face = reader.faceTags && pending?.split(":").at(-1) === "triangle";
    const size = xml.position - xml.startTagPosition;
    if (size > (face ? maxBufferLength : MAX_TAG)) throw new LimitError(path, face ? "paint" : "metadata");
    if (size > MAX_TAG && Object.keys(xml.tag?.attributes ?? {}).length > 64) throw new LimitError(path, "paint");
  };
  xml.ondoctype = xml.onsgmldeclaration = blocked;
  xml.onprocessinginstruction = ({ name }) => {
    if (name !== "xml") blocked();
  };
  xml.ontext = xml.oncdata = (text) => {
    if (reader.text) reader.text(text);
    else if (text.trim()) throw new ArchiveError("damaged", path);
  };
  xml.onopentagstart = (tag) => {
    pending = tag.name;
  };
  xml.onopentag = (tag) => {
    checkTag();
    pending = null;
    reader.open(tag, xml.tags.length);
  };
  xml.onclosetag = (name) => reader.close?.(name);
  return {
    write(bytes: Uint8Array) {
      parse(path, () => {
        for (let at = 0; at < bytes.length; at += CHUNK) {
          xml.write(decoder.decode(bytes.subarray(at, at + CHUNK), { stream: true }));
          if (pending) checkTag();
        }
      });
    },
    end() {
      parse(path, () => xml.write(decoder.decode()).close());
    },
  };
}
