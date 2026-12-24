/**
 * Smoke test for index.html's device layer.
 *
 * test-protocol.mjs covers the message builders, but it slices out only the
 * pure core — which is how a `const` declared inside an `if` block and used
 * after it shipped and broke connecting entirely. Syntax checks pass on that;
 * only running the code catches it.
 *
 * So this loads the WHOLE script under a mock DOM and a mock WebHID device that
 * answers 0xFB and 0xFA the way real hardware does, then drives connect, read
 * and write end to end.
 *
 * Run:  node test-app.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "index.html"), "utf8");
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];

let pass = 0, fail = 0;
const ok  = (n, c) => c ? (pass++, console.log("  ok    " + n))
                        : (fail++, console.log("  FAIL  " + n));
const eq  = (n, got, want) => ok(`${n} -> ${got}`, got === want) ||
                              (got !== want && console.log(`        want ${want}`));

/* ---- minimal DOM ---- */
const mkEl = () => {
  const t = {
    children: [], style: {}, dataset: {}, disabled: false, value: "",
    className: "", title: "", selected: false, hidden: false,
    classList: { _s: new Set(), toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); },
                 add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
                 contains(c) { return this._s.has(c); } },
    append(...k) { t.children.push(...k); }, appendChild(k) { t.children.push(k); return k; },
    addEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    focus() {}, click() {}, remove() {}, showModal() { t._open = true; }, close() { t._open = false; },
  };
  // Assigning textContent or innerHTML replaces everything inside the node.
  // The render functions all clear their container that way before refilling
  // it, so a plain property here made every list grow without bound.
  let text = "", html = "";
  Object.defineProperty(t, "textContent", {
    enumerable: true,
    get: () => text || t.children.map(c => c.textContent).join(""),
    set: v => { text = String(v); t.children.length = 0; },
  });
  Object.defineProperty(t, "innerHTML", {
    enumerable: true,
    get: () => html,
    set: v => { html = String(v); t.children.length = 0; },
  });
  return t;
};
// Controls that start disabled in the page must start disabled here too.
// Without this the mock hands back an enabled button no matter what, so a
// connect path that fails to enable one still looks like success — which is
// exactly how a regression that disabled writing on 4-encoder pads slipped
// past a green suite.
const initiallyDisabled = new Set(
  [...html.matchAll(/<(?:button|input|select)[^>]*>/g)]
    .filter(m => /\bdisabled\b/.test(m[0]))
    .map(m => /\bid="([^"]+)"/.exec(m[0])?.[1])
    .filter(Boolean));

const registry = new Map();
const document = {
  getElementById(id) {
    if (!registry.has(id)) {
      const e = mkEl();
      e.disabled = initiallyDisabled.has(id);
      registry.set(id, e);
    }
    return registry.get(id);
  },
  createElement: mkEl,
  createTextNode(t) { const e = mkEl(); e.textContent = String(t); return e; },
  addEventListener() {},
};
function Option(text, value) { const e = mkEl(); e.textContent = text; e.value = value ?? text; return e; }
const store = new Map();
const ls = { getItem: k => (store.has(k) ? store.get(k) : null),
             setItem: (k, v) => store.set(k, String(v)),
             removeItem: k => store.delete(k) };
const windowStub = { addEventListener() {} };

/* ---- a keypad that behaves like a 1189:8842 ----

   This mock *applies* what is written and replays it on the next read. That is
   the difference between testing the write path and testing that it does not
   throw: with a mock that ignored writes, the app's own read-back verification
   could only ever land in the "could not confirm" branch, and every assertion
   below would pass just as well with the verification inverted or its await
   dropped. `deaf` exists so the failing direction can be tested too.

   Records are stored keyed by (layer, slot). The write message and the read
   reply share one layout — only byte 0 differs, 0xFE vs 0xFA — so replaying a
   stored write means swapping that byte and nothing else. */
function makeDevice({ keys = 12, knobs = 2, pid = 0x8842, vid = 0x1189, silent = false, fbByte = 0xfb, knobSlotList = null,
                      descriptor = null, usagePage = 0xff00, productName = "USB Composite Device",
                      ch3 = false } = {}) {
  const listeners = [];
  const sent = [];
  // `descriptor` ({ inputReports, outputReports, featureReports }) makes this
  // mock refuse writes the way Chrome does before they reach a device: no
  // output reports at all, a report longer than declared, or a report id
  // whose presence disagrees with the descriptor. Without a descriptor it
  // behaves as before, like a platform that reports no detail.
  const bytesOf = r => Math.ceil((r.items || [])
    .reduce((n, i) => n + i.reportSize * i.reportCount, 0) / 8);
  const declared = descriptor ? [...(descriptor.inputReports || []),
    ...(descriptor.outputReports || []), ...(descriptor.featureReports || [])] : [];
  const hasIds = declared.some(r => r.reportId);
  const bare = !!descriptor && !hasIds;     // no report ids: 0x03 travels as data
  const config = new Map();          // "layer:slot" -> 64 bytes, read-reply form
  const key = (layer, slot) => `${layer}:${slot}`;

  // Seed a plausible factory config: every key on Mute, every knob action on
  // volume up, across all three layers.
  const seed = (layer, slot, media) =>
    config.set(key(layer, slot),
      [0xfa, slot, layer + 1, 2, 0, 0, 0, 0, 0, 1, media & 0xff, media >> 8]);
  for (let l = 0; l < 3; l++) {
    for (let slot = 1; slot <= keys; slot++) seed(l, slot, 0xe9);
    // Real encoder slots when the caller knows them; the generic run otherwise.
    const ks = knobSlotList || Array.from({ length: knobs * 3 }, (_, i) => 16 + i);
    for (const slot of ks) seed(l, slot, 0xea);
  }

  /* ---- the Alternative B pad ----

     A 4x4 keypad behaves differently enough that pretending otherwise would
     test nothing. Measured on a real 514c:8850 and reproduced here:

       - it answers 0xFB with its true 16/3, which the Standard format cannot
         address, so the app must keep it on its own format;
       - its records are a different shape, count at byte 5;
       - it writes with 0xFD, not 0xFE;
       - "0xFA 16 3" gives 16 records and stops. Only "0xFA 25 0" gives 25,
         which is what `readAs` exists for -- so this mock refuses the honest
         address, or the quirk would go untested;
       - it answers "0xFA B0 <layer>" with its lighting record;
       - and it accepts the three knob colour triplets and stores black.  */
  const led = new Map();            // layer -> [mode, ...triplets]
  if (ch3) {
    config.clear();
    for (let l = 0; l < 3; l++) {
      // Factory defaults: slots 1..25 bound to 'a'..'y'.
      for (let slot = 1; slot <= keys + 3 * knobs; slot++)
        config.set(key(l, slot), [0xfa, slot, l + 1, 1, 1, 1, 0, 0, 0x03 + slot]);
      led.set(l, [0xfa, 0x01, ...Array(19 * 3).fill(0)]);
    }
  }

  const emit = bytes => {
    const buf = new Uint8Array(64);
    buf.set((bare ? [0x03, ...bytes] : bytes).slice(0, 64));
    const data = new DataView(buf.buffer);
    for (const cb of listeners) cb({ reportId: bare ? 0 : 3, data });
  };
  return {
    vendorId: vid, productId: pid, productName,
    opened: false, collections: [{ usagePage, usage: 1, ...(descriptor || {}) }],
    refused: 0,
    sent,
    deaf: false,          // when true, accept writes and store nothing
    config,
    async open() { this.opened = true; },
    addEventListener(_ev, cb) { listeners.push(cb); },
    async sendReport(id, data) {
      if (descriptor) {
        const max = Math.max(0, ...(descriptor.outputReports || []).map(bytesOf));
        if (!max || data.length > max || hasIds !== (id !== 0)) {
          this.refused++;
          throw new Error("Failed to write the report.");
        }
      }
      const raw = Array.from(data);
      const b = bare && raw[0] === 0x03 ? raw.slice(1) : raw;
      sent.push({ id, b, raw });
      if (silent && (b[0] === 0xfb || b[0] === 0xfa)) return;
      if (b[0] === 0xfb) { emit([fbByte, keys, knobs]); return; }
      if (ch3) {
        if (b[0] === 0xfd && b[1] !== 0xfe && !this.deaf) {
          const layer = (b[2] || 1) - 1, slot = b[1];
          if (slot >= 1 && slot < 0xb0) config.set(key(layer, slot), [0xfa, ...b.slice(1)]);
          return;
        }
        if (b[0] === 0xfe && b[1] === 0xb0 && !this.deaf) {
          // Keys store; the three knob triplets are accepted and zeroed.
          const trips = b.slice(4, 4 + 19 * 3);
          for (let i = 16 * 3; i < 19 * 3; i++) trips[i] = 0;
          led.set(b[2], [0xfa, b[3], ...trips]);
          return;
        }
        if (b[0] === 0xfa && b[1] === 0xb0) { emit(led.get(b[2]) || []); return; }
        if (b[0] === 0xfa) {
          // Only the keys + 3*knobs address gets the whole set.
          const layer = (b[3] || 1) - 1;
          const want = b[1] === keys + 3 * knobs && b[2] === 0 ? keys + 3 * knobs : keys;
          let n = 0;
          for (const [k, rec] of config)
            if (k.startsWith(`${layer}:`) && n++ < want) emit(rec);
          return;
        }
        return;
      }
      if (b[0] === 0xfe && !this.deaf) {
        // b[1] slot, b[2] layer (1-based). Store it as the read reply.
        const layer = (b[2] || 1) - 1, slot = b[1];
        if (slot >= 1 && slot < 0xb0) config.set(key(layer, slot), [0xfa, ...b.slice(1)]);
        return;
      }
      if (b[0] === 0xfa) {
        const layer = (b[3] || 1) - 1;
        for (const [k, rec] of config) if (k.startsWith(`${layer}:`)) emit(rec);
      }
    },
  };
}

const device = makeDevice();
// Swappable so a second, differently shaped keypad can be plugged in mid-test.
let current = device;
// A physical keypad can hand back several interfaces from one pick, so
// `current` may be an array. The filters asked for are kept for inspection.
let lastFilters = null;
const navigator = { hid: {
  async requestDevice(opts) { lastFilters = opts.filters; return [].concat(current); },
  addEventListener() {} } };

/* ---- load the real script ---- */
const app = new Function(
  "document", "navigator", "window", "localStorage", "Option", "confirm", "alert", "Blob", "URL",
  script + "\nreturn { connect, writeAll, readAll, detect, bindingReports, preflight, " +
           "alignKnobBase, slotName, knobBase, knobSlotIn, knobAt, readCommand, " +
           "select, renderAll, renderLayoutPick, " +
           "posOfSlot, disconnected, LAYOUTS, effDialect, loadLayout, " +
           "setForced: d => { forcedDialect = d; }, setLayout, " +
           "profile: () => profile, setProfile: p => { profile = p; }, " +
           "layoutOf: () => layout, dialectOf: () => dialect, " +
           "effCaps, applyLed, lightingReports, rgbSelOf: () => rgbSel, " +
           "RGB_SLOT_DEFAULTS, rgbSlotsOf: () => rgbSlots, " +
           "setRgbSlot: (i, c) => { rgbSlots[i] = c; }, saveProfile, $ };"
)(document, navigator, windowStub, ls, Option, () => true, () => {}, class {}, { createObjectURL: () => "", revokeObjectURL() {} });

console.log("\nscript loads and renders without throwing");
eq("  the log element got content", typeof app.$("log").textContent, "string");

/* Read everything the app has logged. This is the assertion that matters:
   connect() catches its own errors and logs them, so a crash inside it leaves
   every button in the state it had already reached and looks like success. The
   first version of this test passed with the bug still in place. */
const logText = () => {
  const out = [];
  const walk = n => { if (!n) return;
    if (typeof n.textContent === "string" && !n.children?.length) out.push(n.textContent);
    (n.children || []).forEach(walk); };
  walk(app.$("log"));
  return out.join(" ");
};

console.log("\nconnect");
await app.connect(false);
const connectLog = logText();
ok("connect logged no failure", !/Connect failed/i.test(connectLog));
ok("  and no ReferenceError", !/is not defined/i.test(connectLog));
eq("status reads connected", app.$("status").textContent, "connected");
eq("connect enabled Write",  app.$("btnWrite").disabled, false);
eq("connect enabled Read",   app.$("btnRead").disabled, false);
eq("connect enabled Blank",  app.$("btnBlank").disabled, false);
eq("connect enabled Repair", app.$("btnRepair").disabled, false);
eq("dialect detected",       app.dialectOf(), "ch57x-1");
eq("layout adopted from the device", `${app.layoutOf().keys}/${app.layoutOf().knobs}`, "12/2");

console.log("\nread from keypad");
await app.readAll();
const p = app.profile();
eq("layer 1 bindings loaded", Object.keys(p.layers[0].bindings).length, 18);
eq("  slot 1 decoded as media", p.layers[0].bindings[1].type, "media");

// The diff dialog blocks until the user confirms, so stand in for that click.
// (That it blocks at all is worth knowing — an earlier version of this test
// hung here, which is the dialog doing its job.)
let dialogsShown = 0;
app.$("diffDlg").showModal = () => {
  dialogsShown++;
  setTimeout(() => app.$("diffGo").onclick?.(), 0);
};

console.log("\nwrite with nothing changed");
device.sent.length = 0;
await app.writeAll();
eq("  sends no records when editor matches device",
   device.sent.filter(s => s.b[0] === 0xfe).length, 0);

console.log("\nwrite after an edit");
// Change one binding so there is something to write.
p.layers[0].bindings[1] = { type: "key", steps: [{ mods: 0x01, code: 0x06 }], delay: 0 };
device.sent.length = 0;
await app.writeAll();
const recs = device.sent.filter(s => s.b[0] === 0xfe);
ok(`wrote records (${recs.length} 0xFE reports)`, recs.length > 0);
eq("  the changed slot was written", recs.some(r => r.b[1] === 1), true);
eq("  as a keyboard binding, ctrl+c",
   recs.some(r => r.b[1] === 1 && r.b[3] === 1 && r.b[10] === 0x01 && r.b[11] === 0x06), true);
ok("no 0xEF was ever sent", !device.sent.some(s => s.b[0] === 0xef));
ok("every report is 64 bytes", device.sent.every(s => s.b.length === 64));
ok("report id is always 3", device.sent.every(s => s.id === 3));
eq("the diff dialog was shown before writing", dialogsShown, 1);
// The app reads the device back after writing. With a mock that stores what it
// is told, that check has to come out clean — and this is the assertion that
// gives the ones above their teeth.
const writeLog = logText();
ok("the write was verified against the device", /Verified/.test(writeLog));
ok("  and confirmed every binding", !/Could not confirm/.test(writeLog));

console.log("\nverification catches a device that stores nothing");
// Same write against a keypad that acknowledges and discards. If this does not
// complain, the verification is decorative.
device.deaf = true;
p.layers[0].bindings[2] = { type: "key", steps: [{ mods: 0x02, code: 0x07 }], delay: 0 };
const beforeDeaf = logText().length;
await app.writeAll();
const deafLog = logText().slice(beforeDeaf);
ok("reports the bindings it could not confirm", /Could not confirm/.test(deafLog));
ok("  and does not claim success",              !/Verified/.test(deafLog));
ok("  and says the keypad is probably fine",    /probably fine/i.test(deafLog));
device.deaf = false;

console.log("\ncapability gating follows the override, not the detected dialect");
// Forcing a format with no backlight command and no read-back must actually
// change what is sent. Gating on the *detected* dialect instead meant a forced
// format still got ch57x-1 LED records and a meaningless read-back diff.
app.setForced("ch57x-2");
const pg = app.profile();
for (const l of pg.layers) l.bindings = {};
pg.layers[0].bindings[1] = { type: "media", media: 0xe9 };
device.sent.length = 0;
let beforeGate = logText().length;
await app.writeAll();
let gateLog = logText().slice(beforeGate);
ok("something was written", device.sent.length > 0);
eq("no backlight records for a format that has none",
   device.sent.filter(r => r.b[1] === 0xb0).length, 0);
ok("and it says the write cannot be checked", /cannot be read back/i.test(gateLog));
app.setForced(null);

// Alternative B does light up, per key, and that is the whole point of
// lightingReports: one record per layer and a single commit, never a record
// for the current layer alone. Forcing it must produce exactly that.
app.setForced("ch57x-3");
device.sent.length = 0;
beforeGate = logText().length;
await app.writeAll();
gateLog = logText().slice(beforeGate);
const ledRecs = device.sent.filter(r => r.b[0] === 0xfe && r.b[1] === 0xb0);
eq("one lighting record per layer for a per-key format", ledRecs.length, 3);
eq("  addressed 0-based, unlike key records",
   ledRecs.map(r => r.b[2]).join(","), "0,1,2");
ok("  every layer gets a non-zero mode, or the pad sits dark",
   ledRecs.every(r => r.b[3] !== 0));
eq("  and 19 colour triplets follow the mode",
   ledRecs[0].b.length >= 4 + 3 * 19, true);
ok("  one commit, after the last layer",
   device.sent.filter(r => r.b[0] === 0xfd && r.b[1] === 0xfe && r.b[2] === 0xff).length >= 1);
ok("and it does not claim the write cannot be checked", !/cannot be read back/i.test(gateLog));
app.setForced(null);

console.log("\nbindings that cannot fit the format stop the write before it starts");
// Force a format that caps macros at 5 steps and has no delay record, then put
// a binding in the editor that breaks both rules. Nothing may reach the device:
// the encoders throw from inside the write loop, so without a pre-flight the
// earlier slots are already changed when it gives up.
app.setForced("ch57x-2");
const long = { type: "key", delay: 0,
               steps: Array.from({ length: 9 }, () => ({ mods: 0, code: 0x04 })) };
const pf = app.profile();
pf.layers[0].bindings[3] = long;
pf.layers[0].bindings[4] = { type: "key", steps: [{ mods: 0, code: 0x04 }], delay: 100 };
const bad = app.preflight();
eq("pre-flight names both offenders", bad.length, 2);
ok("  and says which key and layer", bad.every(m => /^L1 key \d+:/.test(m)));
device.sent.length = 0;
const beforePf = logText().length;
await app.writeAll();
const pfLog = logText().slice(beforePf);
eq("nothing was sent to the device", device.sent.length, 0);
ok("  and the log says so", /Nothing was sent/.test(pfLog));

console.log("\nthe editor survives a binding that cannot be encoded");
// renderEditor previews the bytes a binding will send. The encoders throw for
// the binding above, and unhandled that exception escapes renderEditor ->
// renderAll -> connect(), which then reports a healthy keypad as a failure.
let threw = null;
try { app.select(3, "key 3"); } catch (e) { threw = e; }
eq("selecting it does not throw", threw, null);
try { app.renderAll(); } catch (e) { threw = e; }
eq("re-rendering does not throw", threw, null);
delete pf.layers[0].bindings[3];
delete pf.layers[0].bindings[4];
app.setForced(null);

console.log("\nlayouts that would collide with knob slots are not offered");
// On this dialect knob slots start at 16, so a 16-key layout would make grid
// key 16 and knob 1 ccw the same slot: one binding in two places, each edit
// overwriting the other.
app.renderLayoutPick();
const offered = (app.$("layoutPick").children || []).map(o => o.value);
ok("16-key layouts are hidden on a 15-key dialect", !offered.includes("16/2"));
ok("  but the verified 12+2 layout is offered",      offered.includes("12/2"));
ok("  and none offered can reach a knob slot",
   offered.filter(v => v !== "custom")
          .every(v => Number(v.split("/")[0]) < app.knobBase()));

console.log("\nthree-knob pads keep their third knob");
// Knob 3 lives at slots 22-24. A read ceiling of 21 dropped it, so those
// bindings never loaded and the write verification reported them missing on
// every single write — on hardware nobody here owns. Plug one in and read it.
const dev3 = makeDevice({ keys: 15, knobs: 3 });
eq("knob 3 cw is slot 24", 16 + 3 * 2 + 2, 24);
current = dev3;
app.disconnected();
await app.connect(false);
eq("the 15-key, 3-knob layout was adopted",
   `${app.layoutOf().keys}/${app.layoutOf().knobs}`, "15/3");
await app.readAll();
const p3 = app.profile().layers[0].bindings;
eq("slot 22 (knob 3 ccw) loaded",   p3[22]?.type, "media");
eq("slot 23 (knob 3 press) loaded", p3[23]?.type, "media");
eq("slot 24 (knob 3 cw) loaded",    p3[24]?.type, "media");
eq("all 15 keys plus 9 knob actions", Object.keys(p3).length, 24);
// And writing them back must verify, which is what used to cry wolf.
p3[24] = { type: "media", media: 0xe9 };
const before3 = logText().length;
await app.writeAll();
const log3 = logText().slice(before3);
ok("a knob-3 write verifies clean", /Verified/.test(log3));
ok("  with no false alarm",         !/Could not confirm/.test(log3));
current = device;
app.disconnected();

console.log("\nfour-encoder pads are addressable (PR #1, issue: writing was refused)");
// The SikaiCase 1189:8842 answers 0xFB with 12 keys and 4 encoders. A knob cap
// of 3 rejected that answer and disabled writing while telling the user their
// keypad had not identified itself. Verified on hardware by @geniosid.
const dev4 = makeDevice({
  keys: 12, knobs: 4,
  // 0x10-0x18 for encoders 1-3, then 0x0D-0x0F for encoder 4.
  knobSlotList: [0x10,0x11,0x12, 0x13,0x14,0x15, 0x16,0x17,0x18, 0x0D,0x0E,0x0F],
});
current = dev4;
app.disconnected();
await app.connect(false);
eq("the 12-key, 4-encoder layout is adopted",
   `${app.layoutOf().keys}/${app.layoutOf().knobs}`, "12/4");
eq("writing is enabled", app.$("btnWrite").disabled, false);
ok("and the device is not blamed", !/did not answer 0xFB/.test(logText()));

console.log("\n  its fourth encoder sits below the keys, not above them");
const lay4 = app.LAYOUTS.find(l => l.keys === 12 && l.knobs === 4);
eq("encoder 1 ccw is 0x10", app.knobSlotIn(lay4, 0, 0), 0x10);
eq("encoder 3 cw is 0x18",  app.knobSlotIn(lay4, 2, 2), 0x18);
eq("encoder 4 ccw is 0x0D", app.knobSlotIn(lay4, 3, 0), 0x0D);
eq("encoder 4 cw is 0x0F",  app.knobSlotIn(lay4, 3, 2), 0x0F);
// The generic rule would have put encoder 4 at 0x19-0x1B, past the records.
ok("which the generic rule would have got wrong",
   app.knobSlotIn(null, 3, 0) !== app.knobSlotIn(lay4, 3, 0));
const pos4 = app.posOfSlot(app.layoutOf());
eq("and it is named, not printed as a bare slot",
   app.slotName(0x0E, pos4), "knob 4 press");

console.log("\n  and it is read with the command its firmware answers to");
dev4.sent.length = 0;
await app.readAll();
const p4 = app.profile().layers[0].bindings;
eq("all 24 records loaded", Object.keys(p4).length, 24);
eq("  encoder 4 press came back", p4[0x0E]?.type, "media");
// 15 keys + 3 knobs and 12 keys + 4 knobs are both 24 records; the firmware
// counts keys + 3*knobs, and only the first form makes it reply.
const readCmds = dev4.sent.filter(r => r.b[0] === 0xfa);
ok("a read was issued", readCmds.length > 0);
eq("addressed as 15 keys", readCmds[0].b[1], 0x0F);
eq("  and 3 knobs",        readCmds[0].b[2], 0x03);
current = device;
app.disconnected();

console.log("\nsingle-key pads have a layout to choose (issue #2)");
// The reporter had a one-key pad, picked "0 keys, 1 knobs" as the nearest
// thing, and their Ctrl+S landed on a knob slot and did nothing.
app.renderLayoutPick();
const opts = (app.$("layoutPick").children || []).map(o => o.value);
ok("1 key, 0 knobs is offered", opts.includes("1/0"));
app.setLayout(app.LAYOUTS.find(l => l.keys === 1 && l.knobs === 0));
eq("its only key is slot 1", app.posOfSlot(app.layoutOf()).get(1), 1);
app.setLayout(app.LAYOUTS.find(l => l.keys === 12 && l.knobs === 2));

console.log("\nreport framing follows the descriptor (issue #3)");
// A 1189:8890 refused all three command formats in under a second with
// "Failed to write the report." — not one byte left the browser, because
// every device got report id 3 at 64 bytes whatever its descriptor said.
const out64 = n => ({ reportId: n, items: [{ reportSize: 8, reportCount: 64 }] });
const VENDOR_IDS_FOR_TEST = [0x1189, 0x514c];

// First, the guarantee: the verified descriptor gets exactly what it got before.
const devV = makeDevice({ descriptor: { inputReports: [out64(3)], outputReports: [out64(3)] } });
current = devV; app.disconnected(); await app.connect(false);
await app.readAll();
eq("verified descriptor: nothing refused", devV.refused, 0);
ok("  every report still id 3 at 64 bytes",
   devV.sent.length > 0 && devV.sent.every(r => r.id === 3 && r.raw.length === 64));
ok("  and no framing change is announced", !/Framing adjusted/.test(logText()));

// A keypad with no report ids. Chrome refuses id 3 outright.
const devB = makeDevice({ descriptor: { inputReports: [out64(0)], outputReports: [out64(0)] } });
current = devB; app.disconnected();
const beforeB = logText().length;
await app.connect(false);
const logB = logText().slice(beforeB);
ok("no report ids: the adjustment is announced", /Framing adjusted.*no report ids/.test(logB));
ok("  and the descriptor is shown", /Reports: in 0 \(64 bytes\), out 0 \(64 bytes\)/.test(logB));
eq("  identify got through and the layout was read",
   `${app.layoutOf().keys}/${app.layoutOf().knobs}`, "12/2");
eq("  so writing is enabled", app.$("btnWrite").disabled, false);
await app.readAll();
eq("  a full read comes back", Object.keys(app.profile().layers[0].bindings).length, 18);
app.profile().layers[0].bindings[1] = { type: "key", steps: [{ mods: 0x01, code: 0x06 }], delay: 0 };
const beforeW = logText().length;
await app.writeAll();
const logW = logText().slice(beforeW);
eq("  the browser refused nothing", devB.refused, 0);
ok("  and the write verified", /Verified/.test(logW));
ok("  every report sent as id 0 with 0x03 leading",
   devB.sent.every(r => r.id === 0 && r.raw[0] === 0x03));

// A keypad declaring only feature reports cannot be written with output
// reports at all. Say so on connect, and name the refusal when it happens.
const devF = makeDevice({ descriptor: { inputReports: [out64(3)], outputReports: [],
                                        featureReports: [out64(3)] } });
current = devF; app.disconnected();
const beforeF = logText().length;
await app.connect(false);
ok("feature-only: diagnosed on connect", /declares only feature reports/.test(logText().slice(beforeF)));
app.setLayout(app.LAYOUTS.find(l => l.keys === 12 && l.knobs === 2));
app.profile().layers[0].bindings[1] = { type: "media", media: 0xe9 };
const beforeF2 = logText().length;
await app.readAll();
ok("  and a refused write names what was sent and where to look",
   /Sent 0x[0-9a-f]{2} as report id 3, 64 bytes.*chrome:\/\/device-log/.test(logText().slice(beforeF2)));
current = device; app.disconnected();

console.log("\none pick, several interfaces: the configuration one is opened (issue #3)");
// Atom-66's 1189:8890 came back through "Device not listed?" as its
// media-key interface — Consumer page, one 2-byte input report — because the
// app opened whichever interface the picker listed first.
const mediaIface  = makeDevice({ pid: 0x8890, usagePage: 0x0c });
const configIface = makeDevice({ pid: 0x8842 });
current = [mediaIface, configIface];
app.disconnected();
const beforeI = logText().length;
await app.connect(true);                    // the "Device not listed?" path
const logI = logText().slice(beforeI);
eq("the unfiltered search really is unfiltered", JSON.stringify(lastFilters), "[]");
eq("the media interface was left alone",  mediaIface.opened, false);
eq("the configuration interface was opened", configIface.opened, true);
ok("  and the log lists both and says which", /2 HID interfaces: 1\) 0x000C, 2\) 0xFF00\. Using 2/.test(logI));
ok("  so the device was not written off", !/declares no output reports/.test(logI));
current = device; app.disconnected();
await app.connect(false);
ok("the normal search still asks for the vendor page only",
   lastFilters.every(f => f.usagePage === 0xff00 && VENDOR_IDS_FOR_TEST.includes(f.vendorId)));
app.disconnected();

console.log("\nan LCKEY gets LCTECH's own format, end to end");
// Decoded from the vendor's configurator: no report ids, one 12-byte report
// per binding starting with its type byte, no commit, no wake-up. The mock
// refuses mis-framed writes the way Chrome does.
const lc = makeDevice({ pid: 0x8890, productName: "LCKEY",
  descriptor: { outputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 12 }] }] } });
current = lc; app.disconnected();
const beforeLc = logText().length;
await app.connect(false);
eq("the format is chosen from the product name", app.effDialect(), "lctech");
eq("nothing was sent on connect (no wake-up)", lc.sent.length, 0);
app.setLayout(app.LAYOUTS.find(l => l.keys === 3 && l.knobs === 1));
const pl = app.profile();
for (const l of pl.layers) l.bindings = {};
pl.layers[0].bindings[1] = { type: "key", steps: [{ mods: 0x01, code: 0x06 }], delay: 0 };
pl.layers[1].bindings[2] = { type: "media", media: 0xe9 };
app.alignKnobBase();
await app.writeAll();
eq("the browser refused nothing", lc.refused, 0);
eq("one report per binding, nothing else", lc.sent.length, 2);
eq("  each 12 bytes, no report id", lc.sent.every(r => r.id === 0 && r.raw.length === 12), true);
eq("  Ctrl+C as LCTECH writes it", lc.sent[0].raw.join(), [1, 1, 1, 0, 1, 0, 6, 0, 0, 0, 0, 0].join());
eq("  volume up on layer 2", lc.sent[1].raw.join(), [2, 2, 2, 0, 0x80, 0, 0, 0, 0, 0, 0, 0].join());
eq("  and no ch57x commands at all",
   lc.sent.some(r => [0xfe, 0xfd, 0xaa, 0xfa, 0xfb, 0x03].includes(r.raw[0])), false);
current = device; app.disconnected();

console.log("\nthe 6-key layout opens the way it is held, and old saves are corrected");
app.setLayout(app.LAYOUTS.find(l => l.keys === 6 && l.knobs === 1));
eq("picking it starts knob-right (clockwise)", app.layoutOf().orientation, "clockwise");
store.set("macropad-rebind.layout.v1",
  JSON.stringify({ keys: 6, knobs: 1, cols: 3, rows: 2, orientation: "clockwise" }));
const reloaded = app.loadLayout();
eq("a layout saved with the old 3x2 shape loads as 2x3", `${reloaded.cols}x${reloaded.rows}`, "2x3");
eq("  keeping how it was held", reloaded.orientation, "clockwise");
app.setLayout(app.LAYOUTS.find(l => l.keys === 12 && l.knobs === 2));
app.setOrientation?.("normal");

console.log("\nknob bindings follow the dialect's numbering");
// Slot numbers are what gets persisted, and a knob's slot depends on the
// format (base 13, 16 or 17). Without a remap, saved knob bindings are written
// to real keys on the next keypad.
app.setProfile({
  knobBase: 13,
  layers: [{ bindings: { 5: { type: "media", media: 0xe9 },
                         13: { type: "media", media: 0xea } },
             led: { mode: "backlight", color: 1 } },
           { bindings: {}, led: { mode: "backlight", color: 1 } },
           { bindings: {}, led: { mode: "backlight", color: 1 } }],
});
const movedN = app.alignKnobBase();
eq("one knob binding moved", movedN, 1);
eq("  base 13 knob 1 ccw became slot 16",
   app.profile().layers[0].bindings[16]?.media, 0xea);
eq("  the old slot is gone", app.profile().layers[0].bindings[13], undefined);
eq("  the key binding stayed put", app.profile().layers[0].bindings[5]?.media, 0xe9);
eq("  and the base is stamped", app.profile().knobBase, 16);
eq("running it again moves nothing", app.alignKnobBase(), 0);

console.log("\nslot names survive a moved knob base");
const pos = app.posOfSlot(app.layoutOf());
eq("slot 16 is knob 1 ccw", app.slotName(16, pos), "knob 1 ccw");
eq("slot 24 is knob 3 cw",  app.slotName(24, pos), "knob 3 cw");
ok("a slot below the base is never a negative knob",
   !/knob 0|undefined/.test(app.slotName(13, pos)));

console.log("\na USB id filed under another format, but the keypad answers the standard one");
// 514c:8850 is listed as ch57x-3, which has no read or lighting command. A
// 12-key, 4-knob unit with that id answers 0xFB and 0xFA like the standard
// format, and was left with Read and lighting disabled. The keypad's own
// answer should overrule the id table.
const KNOBS4 = [0x10,0x11,0x12, 0x13,0x14,0x15, 0x16,0x17,0x18, 0x0D,0x0E,0x0F];
const d8850 = makeDevice({ vid: 0x514c, pid: 0x8850, keys: 12, knobs: 4, knobSlotList: KNOBS4 });
current = d8850; app.disconnected();
const before8850 = logText().length;
await app.connect(false);
const log8850 = logText().slice(before8850);
eq("it is treated as the standard format", app.effDialect(), "ch57x-1");
ok("  and the log says why", /answers the standard read commands/.test(log8850));
eq("  Read is enabled",            app.$("btnRead").disabled, false);
eq("  Detect is enabled",          app.$("btnDetect").disabled, false);
eq("  Apply lighting is enabled",  app.$("btnApplyLed").disabled, false);
eq("  Write is enabled",           app.$("btnWrite").disabled, false);
eq("  the 12+4 layout is adopted", `${app.layoutOf().keys}/${app.layoutOf().knobs}`, "12/4");
// Repair sends 0xFC with the chosen model; its description must name that
// model, not the "12 keys, 2 knobs" it used to say for every pad.
eq("  and Repair says what it would declare", app.$("repairShape").textContent, "12 keys, 4 knobs");
ok("  no 'untested format' warning", !/never been tried on real hardware/.test(log8850));
d8850.sent.length = 0;
await app.readAll();
eq("  a full read returns 24 records", Object.keys(app.profile().layers[0].bindings).length, 24);
app.profile().layers[0].bindings[1] = { type: "key", steps: [{ mods: 0x01, code: 0x06 }], delay: 0 };
d8850.sent.length = 0;
const before8850w = logText().length;
await app.writeAll();
ok("  a write verifies", /Verified/.test(logText().slice(before8850w)));
// 0xFD also begins the standard format's commit (FD FE FF); what marks the
// other format is a 0xFD *binding*, whose second byte is a slot, not 0xFE.
ok("  and was sent in the standard format (0xFE records), not as 0xFD bindings",
   d8850.sent.some(r => r.b[0] === 0xfe) &&
   !d8850.sent.some(r => r.b[0] === 0xfd && r.b[1] !== 0xfe));
current = device; app.disconnected();

console.log("\n  but a keypad that stays silent keeps the format its id says");
const mute = makeDevice({ vid: 0x514c, pid: 0x8850, silent: true });
current = mute; app.disconnected();
await app.connect(false);
eq("it stays ch57x-3", app.effDialect(), "ch57x-3");
eq("  Read stays disabled", app.$("btnRead").disabled, true);
eq("  Apply lighting stays disabled", app.$("btnApplyLed").disabled, true);
eq("  Repair stays disabled (nothing answered)", app.$("btnRepair").disabled, true);
ok("  only a wake-up and 0xFB were sent, no writes",
   mute.sent.every(r => r.b.every(x => x === 0) || r.b[0] === 0xfb));
console.log("\n  and picking a format by hand refreshes the controls");
app.$("formatPick").onchange({ target: { value: "ch57x-1" } });
eq("forcing Standard enables Read", app.$("btnRead").disabled, false);
eq("  and Apply lighting", app.$("btnApplyLed").disabled, false);
eq("  but not Repair — the keypad never answered", app.$("btnRepair").disabled, true);
eq("  nor Blank, for the same reason", app.$("btnBlank").disabled, true);
app.$("formatPick").onchange({ target: { value: "" } });
eq("back to automatic disables Read again", app.$("btnRead").disabled, true);
current = device; app.disconnected();

console.log("\n  and so does one whose only reply is not an answer to 0xFB");
const stray = makeDevice({ vid: 0x514c, pid: 0x8850, fbByte: 0xaa });
current = stray; app.disconnected();
const beforeStray = logText().length;
await app.connect(false);
eq("a reply not starting with 0xFB is not evidence", app.effDialect(), "ch57x-3");
ok("  and the log says why", /does not begin with 0xFB/.test(logText().slice(beforeStray)));
eq("  Read stays disabled", app.$("btnRead").disabled, true);
current = device; app.disconnected();

console.log("\n  and one whose answer describes a layout Standard cannot address");
// Answering 0xFB is evidence only if the layout fits the format being switched
// to: Standard stops at 15 keys, and a 4x4 pad of the other format answering
// "16 keys" must not be moved onto it, where key 16 would land on a knob slot.
const big = makeDevice({ vid: 0x514c, pid: 0x8850, keys: 16, knobs: 0 });
current = big; app.disconnected();
await app.connect(false);
eq("16 keys keeps the format the id says", app.effDialect(), "ch57x-3");
current = device; app.disconnected();

console.log("\n  and the probe is for 514c:8850 only: a 1189:8890 that answers 0xFB keeps its format");
// 8890 has key bindings confirmed under ch57x-2 on real hardware, and its format
// is disputed; being able to answer a read is not a reason to move it.
const p8890 = makeDevice({ pid: 0x8890, productName: "6 Key Pad" });
current = p8890; app.disconnected();
await app.connect(false);
eq("it stays ch57x-2", app.effDialect(), "ch57x-2");
ok("  and 0xFB was never sent to it", !p8890.sent.some(r => r.b[0] === 0xfb));
current = device; app.disconnected();

console.log("\nknob bindings are shown on the knobs, not only in a tooltip");
// Each knob lists turn-left, press and turn-right with what they are bound to,
// the way a keycap does. They used to be bare glyphs with the binding in a
// hover tooltip, so a pad's knobs could not be read at a glance.
app.setLayout({ ...app.LAYOUTS.find(l => l.keys === 12 && l.knobs === 4), natural: "normal" });
const kp = app.profile();
for (const l of kp.layers) l.bindings = {};
kp.layers[0].bindings[0x10] = { type: "key", steps: [{ mods: 0x01, code: 0x1d }], delay: 0 };  // knob 1 ccw: Ctrl+Z
kp.layers[0].bindings[0x12] = { type: "media", media: 0xe9 };                                    // knob 1 cw: volume up
kp.layers[0].bindings[0x0E] = { type: "key", steps: [{ mods: 0, code: 0x58 }], delay: 0 };       // knob 4 press: Num Enter
app.renderAll();
const rows = [];
const collect = n => { if (!n) return;
  if (/\bknob-act\b/.test(n.className || "")) rows.push(n);
  (n.children || []).forEach(collect); };
collect(app.$("knobs"));
eq("four knobs, three actions each", rows.length, 12);
eq("knob 1 turn left shows its shortcut",  rows[0].textContent.includes("Ctrl+Z"), true);
eq("knob 1 turn right shows its media key", rows[2].textContent.includes("Volume up"), true);
eq("knob 4 press shows its key (stored below the keys)", rows[10].textContent.includes("Num Enter"), true);
eq("an unbound action says so", rows[1].textContent.includes("unset"), true);
ok("  and is styled as empty", /\bempty\b/.test(rows[1].className));
ok("a bound action is styled as bound", /\bbound\b/.test(rows[0].className));
ok("the full text is still the tooltip", rows[0].title.includes("Ctrl+Z") && /turn left/.test(rows[0].title));
rows[4].onclick();                               // knob 2 press
eq("clicking a row selects that action", app.$("editorTitle").textContent, "Knob 2 press");

console.log("\nan override does not outlive the keypad it was set for");
app.setForced("ch57x-3");
eq("the override is in force", app.effDialect(), "ch57x-3");
app.disconnected();
eq("unplugging clears it", app.effDialect(), "ch57x-1");

/* ------------------------------------------------------------------
   A 4x4 keypad, end to end.

   This is the keypad the Alternative B support was written for and
   confirmed on: 16 keys, 3 knobs, 514c:8850. Everything here was measured
   on the physical unit first -- see docs/PROTOCOL.md -- and the mock is
   built to behave the same way, including the awkward parts.
   ------------------------------------------------------------------ */
console.log("\na 4x4 keypad, end to end");
const pad44 = makeDevice({ vid: 0x514c, pid: 0x8850, keys: 16, knobs: 3, ch3: true });
current = pad44; app.disconnected();
let before44 = logText().length;
await app.connect(false);
{
  const log44 = logText().slice(before44);
  eq("it keeps its own format", app.effDialect(), "ch57x-3");
  eq("  which is not promoted to Standard", app.effDialect() !== "ch57x-1", true);
  eq("  and the layout is adopted from the keypad",
     `${app.layoutOf().keys}/${app.layoutOf().knobs}`, "16/3");
  eq("  Read is available", app.$("btnRead").disabled, false);
  eq("  Write is available", app.$("btnWrite").disabled, false);
  eq("  so is lighting", app.$("btnApplyLed").disabled, false);
  // The connect log used to tell every non-Standard pad it could not be read
  // back and that its model had to be set by hand. Both are now untrue here.
  ok("  and it is not told it cannot be read back", !/no way to read the keypad back/i.test(log44));
  ok("  nor to set its model by hand", !/cannot be asked/i.test(log44));
  // Blanking stays off: it sends Standard-shaped empty records and 0xFC.
  eq("  but Blank stays off", app.$("btnBlank").disabled, true);
  eq("  and so does Repair", app.$("btnRepair").disabled, true);
}

console.log("\n  reading it back gets the bindings and the colours");
{
  // The read must be addressed as 25 keys / 0 knobs, not 16/3. The mock only
  // answers in full for the former, exactly as the hardware does.
  // 0xFA 25 0 <layer>, not 0xFA 16 3 <layer>.
  eq("addressed as keys + 3*knobs",
     app.readCommand(16, 3, 1).map(b => b.toString(16)).join(" "), "fa 19 0 1");
  pad44.sent.length = 0;
  await app.readAll();
  const prof = app.profile();
  const bound = Object.keys(prof.layers[0].bindings).length;
  eq("all 25 slots came back", bound, 25);
  // Factory defaults in the mock are 'a' upwards, as on the real pad.
  eq("  slot 1 decoded",  prof.layers[0].bindings[1].steps[0].code, 0x04);
  eq("  slot 16 decoded", prof.layers[0].bindings[16].steps[0].code, 0x13);
  eq("  slot 25 decoded", prof.layers[0].bindings[25].steps[0].code, 0x1c);
  ok("  and the count was read from byte 5, not byte 9",
     prof.layers[0].bindings[1].steps.length === 1);
  ok("the lighting record was asked for",
     pad44.sent.some(r => r.b[0] === 0xfa && r.b[1] === 0xb0));
  eq("  and its colours landed in the editor",
     /^#[0-9a-f]{6}$/.test(prof.layers[0].rgb.keys[0]), true);
}

console.log("\n  and writing sends bindings in its own shape, plus every layer's colours");
{
  const prof = app.profile();
  for (const l of prof.layers) l.bindings = {};
  prof.layers[0].bindings[16] = { type: "key", delay: 0, steps: [{ mods: 0, code: 0x1d }] };
  prof.layers[0].rgb = { mode: 1, keys: Array(16).fill("#ff00ff"), knobs: "#0000ff" };
  prof.layers[1].rgb = { mode: 1, keys: Array(16).fill("#00ff00"), knobs: "#0000ff" };
  prof.layers[2].rgb = { mode: 1, keys: Array(16).fill("#ffff00"), knobs: "#0000ff" };
  pad44.sent.length = 0;
  const beforeW = logText().length;
  await app.writeAll();
  const wlog = logText().slice(beforeW);
  ok("bindings go out as 0xFD", pad44.sent.some(r => r.b[0] === 0xfd && r.b[1] === 16));
  const ledW = pad44.sent.filter(r => r.b[0] === 0xfe && r.b[1] === 0xb0);
  eq("one colour record per layer", ledW.length, 3);
  eq("  layers 0, 1, 2", ledW.map(r => r.b[2]).join(","), "0,1,2");
  ok("  none of them switched off", ledW.every(r => r.b[3] !== 0));
  ok("and the write verified", /Verified/.test(wlog));

  // Read the colours back off the mock and check they survived the trip.
  await app.readAll();
  const after = app.profile();
  eq("layer 1 colour round-tripped", after.layers[0].rgb.keys[0], "#ff00ff");
  eq("layer 2 colour round-tripped", after.layers[1].rgb.keys[0], "#00ff00");
  eq("layer 3 colour round-tripped", after.layers[2].rgb.keys[0], "#ffff00");
  eq("  mode too",                   after.layers[0].rgb.mode, 1);
  // Measured on the real pad: it takes the knob triplets and stores black.
  eq("the knobs come back black whatever was sent", after.layers[0].rgb.knobs, "#000000");
}

console.log("\n  a 4x4 that will not identify itself gets nothing it cannot be shown to do");
{
  const mute = makeDevice({ vid: 0x514c, pid: 0x8850, keys: 16, knobs: 3, ch3: true, silent: true });
  current = mute; app.disconnected();
  const beforeMute = logText().length;
  await app.connect(false);
  const mlog = logText().slice(beforeMute);
  eq("read is withdrawn",     app.effCaps().read, false);
  eq("  and so is lighting",  app.effCaps().led, false);
  eq("  Read is disabled",    app.$("btnRead").disabled, true);
  ok("  and the log says why", /did not answer the identify command/.test(mlog));
  // The narrowing belongs to the keypad, not to the format, so re-picking the
  // same format by hand does not argue it away -- this pad still did not answer.
  app.setForced("ch57x-3");
  eq("re-picking the same format changes nothing", app.effCaps().read, false);
  // Picking a *different* format is a different claim, and gets that format's.
  app.setForced("ch57x-1");
  eq("another format gets its own capabilities", app.effCaps().read, true);
  app.setForced(null);
  eq("  and letting go returns to the narrowed one", app.effCaps().read, false);
  // Writing bindings is not affected: that never depended on an answer.
  eq("writing is still offered", app.$("btnWrite").disabled, false);
  current = device; app.disconnected();
  eq("unplugging clears the narrowing", app.effCaps().read, true);
}

console.log("\nthe saved-colour slots are scratch space and must stay that way");
{
  // Eight colours to hand so matching two keys does not mean hitting the same
  // pixel in the picker twice. Asked for explicitly, including that they are
  // not to persist -- so that is what is pinned here, not just the defaults.
  eq("eight slots", app.RGB_SLOT_DEFAULTS.length, 8);
  eq("  red, green, blue first",
     app.RGB_SLOT_DEFAULTS.slice(0, 3).join(","), "#ff0000,#00ff00,#0000ff");
  eq("  then cyan, magenta, yellow",
     app.RGB_SLOT_DEFAULTS.slice(3, 6).join(","), "#00ffff,#ff00ff,#ffff00");
  eq("  then white and black",
     app.RGB_SLOT_DEFAULTS.slice(6).join(","), "#ffffff,#000000");
  eq("  all are valid colours",
     app.RGB_SLOT_DEFAULTS.every(c => /^#[0-9a-f]{6}$/.test(c)), true);
  eq("  and all distinct", new Set(app.RGB_SLOT_DEFAULTS).size, 8);

  // The live slots start from the defaults but are a copy: overwriting one
  // must not quietly edit the constant the next page load reads from.
  app.setRgbSlot(0, "#123456");
  eq("a slot can be overwritten", app.rgbSlotsOf()[0], "#123456");
  eq("  without touching the defaults", app.RGB_SLOT_DEFAULTS[0], "#ff0000");

  // The whole point: they live for the page and nowhere else.
  app.saveProfile();
  const saved = JSON.stringify([...store.entries()]);
  ok("nothing about them reaches storage", !/123456/.test(saved));
  ok("  not even the default list",      !/ff0000.*00ff00.*0000ff/.test(saved));
  app.setRgbSlot(0, app.RGB_SLOT_DEFAULTS[0]);
}

console.log("\n  a read keeps the keypad's own knob numbering");
{
  /* A profile read off the device is keyed by the slot numbers the device
     itself used. Saying it is in some other numbering makes alignKnobBase
     "correct" it on the next connect, which slides every slot from the old
     base upwards: on a 4x4 that turns key 16 into knob 1 and pushes knob 3's
     last action off the end of the keypad. Measured on a real 514c:8850,
     where it rewrote nine knob slots one letter out. */
  current = pad44; app.disconnected();
  await app.connect(false);
  await app.readAll();
  eq("the profile is stamped with the keypad's base", app.profile().knobBase, 17);
  const before = JSON.stringify(app.profile().layers[0].bindings);

  app.disconnected();
  await app.connect(false);
  const after = app.profile().layers[0].bindings;
  ok("reconnecting moves nothing", JSON.stringify(after) === before);
  ok("  key 16 is still a key", !!after[16]);
  eq("  knob 3's last action still sits at slot 25", !!after[25], true);
  eq("  and nothing was pushed past the last slot", after[26], undefined);
}

const allLog = logText();
ok("nothing anywhere logged a ReferenceError", !/is not defined/i.test(allLog));
ok("nothing anywhere logged a TypeError",      !/undefined is not|cannot read/i.test(allLog));

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
