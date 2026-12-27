import { createHash } from "node:crypto";
import { GlobalFonts } from "@napi-rs/canvas";
import { getDb } from "./db.js";
import { PlanError } from "./h3plan.js";
import type { FontFile } from "../shared/production.js";

const registered = new Set<string>();
const view = (id:string,name:string):FontFile => ({id,name,url:"/api/productions/fonts/"+id});
export function listFonts() {
  const rows=getDb().prepare("SELECT id,name FROM production_fonts ORDER BY name").all() as {id:string;name:string}[];
  return rows.map(f=>view(f.id,f.name));
}
function install(id:string, data:Buffer) {
  if (registered.has(id)) return;
  if (!GlobalFonts.register(data,id)) throw new PlanError("The font cannot be decoded.");
  registered.add(id);
}
export function saveFont(name:string,data:Buffer) {
  if (data.length<32 || data.length>5*1024*1024) throw new PlanError("Fonts must be under 5 MiB.");
  const mime = new Map([[0x774f4632,"font/woff2"],[0x774f4646,"font/woff"],[0x00010000,"font/ttf"],[0x4f54544f,"font/otf"]]).get(data.readUInt32BE(0));
  if (!mime) throw new PlanError("Choose a WOFF2, WOFF, TTF or OTF font.");
  const id="rh"+createHash("sha256").update(data).digest("hex");
  install(id,data);
  const label=name.split(/[\\/]/).pop()!.slice(0,100);
  getDb().prepare("INSERT OR IGNORE INTO production_fonts(id,name,mime,data) VALUES(?,?,?,?)").run(id,label,mime,data);
  return view(id,label);
}
export function readFont(id:string) {
  const row = getDb().prepare("SELECT data,mime FROM production_fonts WHERE id=?").get(id) as {data:Uint8Array;mime:string}|undefined;
  if(!row || "rh"+createHash("sha256").update(row.data).digest("hex")!==id) throw new PlanError("Missing or damaged font in this workspace.");
  install(id,Buffer.from(row.data));
  return row;
}
