/**
 * Bukti bahwa entry `dsh-self-improved` kini terlihat oleh model settings DSH 0.1.7.
 *
 * DSH 0.1.7 menghapus `ctx.settings.register()`: namespace setelan diturunkan dari Config plugin
 * sendiri, dan `describe()` membuang setiap entry yang `volatileForm()`-nya undefined. Plugin yang
 * Config-nya tanpa field `.volatile()` karena itu hilang total dari Web — gejalanya
 * "Settings namespace unavailable (dsh-self-improved not registered server-side?)".
 *
 * Yang diuji di sini bukan tiruan: `volatileForm` / `isVolatilePath` / `plainConfig` / `projectForm`
 * diambil apa adanya dari bundel Desktop 0.1.7 lewat temp-module yang mengekspornya, jadi
 * perilakunya identik dengan `describe()` asli.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const APP = "/Applications/DSH Desktop.app/Contents/Resources/app";
const SETTINGS_BUNDLE = join(APP, "node_modules/@deepseek-ai/dsh-settings/lib/index.js");
const CLIENT = "/Users/promac/dsh-plugins/dsh-self-improved/lib/index.js";

if (!existsSync(SETTINGS_BUNDLE)) {
  console.log("SKIP: bundel Desktop 0.1.7 tidak ada di mesin ini");
  process.exit(0);
}

/** Salin bundel settings ke temp-module yang mengekspor helper internalnya (node_modules milik app). */
const tmp = "/tmp/dsi-volatile-export";
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
symlinkSync(join(APP, "node_modules"), join(tmp, "node_modules"));
const exportPath = join(tmp, "dsh-settings-export.mjs");
writeFileSync(exportPath, `${readFileSync(SETTINGS_BUNDLE, "utf8")}\nexport { volatileForm, isVolatilePath, plainConfig, projectForm };\n`);

const { volatileForm, isVolatilePath, plainConfig, projectForm } = await import(pathToFileURL(exportPath).href);
const cosmo = await import(pathToFileURL(join(APP, "node_modules/@deepseek-ai/cosmokit/lib/index.js")).href);
const { Config } = await import(pathToFileURL(CLIENT).href);

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
  if (ok) { pass += 1; console.log(`✅  ${name}${extra ? `   [${extra}]` : ""}`); }
  else { fail += 1; console.log(`❌  ${name}${extra ? `   [${extra}]` : ""}`); }
};

// 1. Config.ui harus jadi volatile ref, dan field lain tetap nilai biasa —
//    inilah yang menjaga seluruh pembacaan `config.x` yang sudah ada tetap berfungsi.
const resolved = Config({});
check("Config({}).ui adalah volatile ref", cosmo.isVolatile(resolved.ui), `isFrozen=${Object.isFrozen(resolved.ui)}`);
check("Config({}).enabled tetap nilai biasa", resolved.enabled === true && !cosmo.isVolatile(resolved.enabled));

// 2. describe(): entry dibuang kalau volatileForm undefined — akar masalah lama.
const form = volatileForm(Config);
check("volatileForm(Config) tidak undefined (entry jadi terlihat)", form !== void 0);
check("volatileForm memuat ui", Boolean(form?.dict?.ui));
check("volatileForm tidak memuat field non-volatile", Boolean(form?.dict) && form.dict.enabled === void 0);

// 3. Nilai yang sampai ke Web: plainConfig melepas ref, projectForm menyaring per form.
const value = projectForm(form, plainConfig(resolved));
check("value.ui.snapshot sampai ke Web", typeof value?.ui?.snapshot === "string", JSON.stringify(Object.keys(value ?? {})));
check("value.ui.config sampai ke Web", typeof value?.ui?.config === "string");
check("field non-volatile tidak ikut (memang model 0.1.7)", value.enabled === void 0);

// 4. Jalur tulis: hanya path di bawah node volatile yang boleh — karena itu form
//    mengirim lewat ui.set, bukan mutate field langsung.
check("isVolatilePath(['ui','set']) true", isVolatilePath(Config, ["ui", "set"]) === true);
check("isVolatilePath(['ui','want']) true", isVolatilePath(Config, ["ui", "want"]) === true);
check("isVolatilePath(['ui','action']) true", isVolatilePath(Config, ["ui", "action"]) === true);
check("isVolatilePath(['enabled']) false (mutate langsung ditolak server)", isVolatilePath(Config, ["enabled"]) === false);

// 5. Jalur tulis host: settings.update → loader._commitVolatile memakai volatileEntries(fiber.config)
//    dan updateVolatile(ref, kandidat). Ref yang ditemukan itulah yang dipegang plugin, jadi
//    membuktikan keduanya bekerja = membuktikan tulis dari settings.update sampai ke plugin.
const entries = cosmo.volatileEntries(resolved);
check("loader menemukan tepat satu ref volatile di path ['ui']",
  entries.length === 1 && JSON.stringify(entries[0].path) === '["ui"]',
  JSON.stringify(entries.map((e) => e.path)));
const candidate = Config({ ui: { want: "token-123" } });
check("kandidat resolve membawa nilai baru", candidate.ui.get().want === "token-123");
cosmo.updateVolatile(entries[0].ref, candidate.ui);
check("updateVolatile mengubah nilai yang dibaca plugin", resolved.ui.get().want === "token-123");

console.log(`\nRESULT: ${fail === 0 ? "ALL PASS" : "FAILED"}  (${pass} lulus, ${fail} gagal)`);
process.exit(fail === 0 ? 0 : 1);
