import { StreamLanguage } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
export async function language(name: string): Promise<Extension> {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "html":
    case "htm":
      return (await import("@codemirror/lang-html")).html();
    case "css":
      return (await import("@codemirror/lang-css")).css();
    case "vue":
    case "js":
    case "ts":
    case "mjs":
      return (await import("@codemirror/lang-javascript")).javascript({
        typescript: ext === "ts",
      });
    case "json":
      return (await import("@codemirror/lang-json")).json();
    case "yml":
    case "yaml":
      return (await import("@codemirror/lang-yaml")).yaml();
    case "py":
      return (await import("@codemirror/lang-python")).python();
    case "xml":
      return (await import("@codemirror/lang-xml")).xml();
    case "sql":
      return (await import("@codemirror/lang-sql")).sql();
    case "md":
      return (await import("@codemirror/lang-markdown")).markdown();
    case "sh":
    case "bash":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/shell")).shell,
      );
    case "conf":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/nginx")).nginx,
      );
    case "toml":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/toml")).toml,
      );
    case "ini":
    case "properties":
      return StreamLanguage.define(
        (await import("@codemirror/legacy-modes/mode/properties")).properties,
      );
    default:
      return [];
  }
}
