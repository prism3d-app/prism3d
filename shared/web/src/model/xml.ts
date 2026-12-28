import { parser, type QualifiedTag } from "sax";
import { ArchiveError } from "../archive";

interface Reader {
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
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError("damaged", path);
  }
}

export function xmlReader(path: string, reader: Reader) {
  const xml = parser(true, { xmlns: true, strictEntities: true, maxTagDepth: 32, maxBufferLength: MAX_TAG });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = false;
  const blocked = (): never => {
    throw new ArchiveError("unsafe", path);
  };
  const checkTag = () => {
    if (xml.position - xml.startTagPosition > MAX_TAG) throw new ArchiveError("too-large", path);
  };
  xml.ondoctype = xml.onsgmldeclaration = blocked;
  xml.onprocessinginstruction = ({ name }) => {
    if (name !== "xml") blocked();
  };
  xml.ontext = xml.oncdata = (text) => {
    if (reader.text) reader.text(text);
    else if (text.trim()) throw new ArchiveError("damaged", path);
  };
  xml.onopentagstart = () => {
    pending = true;
  };
  xml.onopentag = (tag) => {
    checkTag();
    pending = false;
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
