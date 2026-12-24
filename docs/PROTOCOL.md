# CH57x keypad protocol

Wire protocol for the mini keypads that identify as vendor `0x1189` or `0x514C`.
Confirmed against a `1189:8842` with 12 keys and 2 knobs.

Both vendor ids belong to the same manufacturer and carry the same protocol and
product ids. `0x514C` is unregistered; little-endian it reads `LQ`, matching the
`COM.LQKJ.KEYBOARD` identifier in their macOS installer. Match on the HID
interface rather than the vendor id alone — usage page `0xFF00`, usage `0x01` —
since there may be further ids in the wild.

> **A note on "CH57x".** That name is the convention this ecosystem settled on,
> inherited from the first tool to crack the protocol — it is not a verified
> statement about the silicon. Some of these pads are reported to use a WCH
> CH552G instead, and the microcontroller cannot be identified from software: USB
> descriptors don't carry it, and the vendor application never names it. The only
> software route would be entering the bootloader, which reports a WCH-specific
> USB ID — and that is the one command this project refuses to send.
>
> One piece of evidence does point at CH57x for at least some models: variants of
> this family are sold with Bluetooth, and that needs a radio — which CH552 has no
> trace of, while CH573/CH579 do. Not conclusive, since a cheap pad could pair a
> CH552 with a separate BLE module, but it is the only positive signal available
> without opening a case.
>
> It makes no practical difference either way. The protocol is a property of the
> **firmware**, not the chip, and compatibility is determined by the USB
> vendor/product ID plus the HID interface layout described below. A CH552G
> running this firmware speaks this protocol; a CH57x running something else does
> not. Note also that the wireless variants are still programmed over USB — the
> configuration channel is the wired interface regardless, which retail listings
> confirm: *"if need to use bluetooth function, please first setup when wired."*
>
> The Bluetooth models carry a rechargeable battery and a charge indicator, and
> disable the backlight entirely in wireless mode to save power. A single MCU with
> an integrated radio explains that more economically than a separate BLE module
> alongside a CH552, which nudges those units further toward CH57x.

## Transport

The device presents two HID interfaces:

| Interface | Top-level usage | Reports | Purpose |
|---|---|---|---|
| 0 | vendor page `0xFF00`, usage `0x01` | ID 3 — 64 B in, 64 B out | configuration |
| 1 | keyboard, mouse, consumer control | IDs 1, 2, 4, 5 | the actual typing |

Interface 1 is why the keypad works with no software: it is a plain HID keyboard.
Interface 0 is a private side channel used to rewrite what interface 1 sends.

Because interface 0's top-level collection is a vendor usage rather than a
keyboard, it sits outside the usage classes browsers refuse to expose — which is
what makes a WebHID implementation possible at all.

Every exchange is a 64-byte payload on report ID `0x03`. Note that hidraw
includes the report ID as byte 0 of a read while WebHID does not, so **offsets
shift by one between the two APIs**. All offsets below are WebHID payload
offsets, where byte 0 is the command.

## Not one protocol — four dialects

These keypads do not all speak the same protocol, and the split does not follow
vendor or product id alone:

| Dialect | In the app | Devices | Write command | On hardware |
|---|---|---|---|---|
| **ch57x-1** | Standard | `1189:8840`, `1189:8842`, `1189:8850`, `514c:8851`, and `514c:8850` on a 12-key, 4-knob unit (see below) | `0xFE` | yes |
| ch57x-2 | Alternative A | `1189:8890` | different framing | key bindings, one pad ([#4](https://github.com/jvspier/macropad-rebind/issues/4)) |
| ch57x-3 | Alternative B | `514c:8850`, on units that do not answer `0xFB` | `0xFD` | no |
| lctech | Alternative C | `1189:8890` reporting as **"LCKEY"** | one report per binding | no |

Note that **`1189:8850` and `514c:8850` share a product id and differ** — so any
dispatch has to key on the pair, not on the product id. And **`1189:8890` is not
one keypad**: LCTECH's 3-key pad with an LCD uses that id for a format of its
own, so for that id the product name decides.

Everything documented below is **ch57x-1**, confirmed against a `1189:8842`.

`ch57x-3` differs substantially: the write command is `0xFD`, the header is 5
bytes rather than 10, sequence entries are 3 bytes rather than 2, and modifiers
are not a bitmask — each one is its own entry with a code in `0xF1`–`0xF8`. Its
media and mouse payloads are laid out differently again.

Sending ch57x-1 messages to a ch57x-3 device is **accepted without error and does
nothing useful**, which is how one user came to report that saving appeared to
work while none of the keys did anything. Detect the dialect and refuse rather
than write hopefully.

The mapping comes from
[ch57x-keyboard-tool](https://github.com/kriomant/ch57x-keyboard-tool)'s
`SUPPORTED_DEVICES` table, which has separate implementations per dialect.

### `514c:8850` is at least two different keypads

That table files `514c:8850` under ch57x-3, and for the 4x4 pads it was written
for that is presumably right. It is not right for every unit with that id. A
12-key, 4-knob pad enumerating as "USB Composite Device" — one HID collection on
usage page `0xFF00`, input and output report 3 at 64 bytes each — behaves as the
Standard format in every respect tried:

| Sent | Result |
|---|---|
| `FB FB FB` | replies `FB 0C 04`: 12 keys, 4 knobs |
| `FA 0F 03 <layer>` | 24 records in the Standard layout: slots 1–12, the fourth encoder at `0x0D`–`0x0F`, then `0x10`–`0x18` |
| `FE` records, each followed by `AA AA` / `FD FE FF` / `AA AA` | 72 bindings written (24 slots × 3 layers) and read back matching the editor |
| `FE B0 <layer+1> 08 00 00 00 00 00 01 00 <code>`, then `FD FE FF` | backlight changes, separately for each layer |

The slot arrangement is the one the README's model table gives for the 12-key,
4-encoder SikaiCase `1189:8842`: three encoders at `0x10`–`0x18` and the fourth
stored below the keys, which only answers to a read addressed as 15 keys and 3
knobs.

An id table cannot tell the two kinds of `514c:8850` apart, so the app asks. For
an id filed under ch57x-3 it sends `0xFB`, which is a read and changes nothing.
If the reply begins with `0xFB` and
gives a layout the Standard format can address — at most 15 keys and 4 knobs, at
least one of either — the keypad is treated as Standard for that connection. A
keypad that stays silent, or answers with anything else, keeps the format its id
says. No other format is asked: `1189:8890` has key bindings confirmed under
ch57x-2 and a disputed format already, so it is left as it is, and LCTECH's
expects nothing but its own reports.

**This expectation was wrong.** A real ch57x-3 pad was expected to stay silent,
which was what made the promotion safe. A `514c:8850` with 16 keys and 3 knobs
answers `0xFB` perfectly well — `03 fb 10 03 0b` — and streams its records for
`0xFA` too. What saves the promotion is the other half of the test: 16 keys is
more than the Standard format's 15, so the layout does not fit and the pad keeps
its own format. A ch57x-3 pad that *does* fit, were one to exist, would be
promoted on the strength of an answer that no longer proves anything.

Treat the reply as evidence of liveness, not of format. The honest statement is
that Standard and Alternative B are not distinguished by whether `0xFB` is
answered, only by the geometry in the answer.

### ch57x-3 (514C:8850)

Ported here from ch57x-keyboard-tool's `k8850_4x4.rs` and since **verified
against hardware**: a `514c:8850` with a 4×4 grid and three knobs, bought in
2025. Key bindings store and then type the right character, records read back
byte for byte, and the keys light individually. See
[Per-key RGB](#per-key-rgb-alternative-b) for the lighting, which is a different
command from the Standard format's and was not known when this was written.
Blanking and identity repair are still untried here, and `0xFC` in particular is
not worth guessing at. (A *different* `514c:8850`, with 12 keys and 4 knobs,
speaks the Standard format; see above. The id alone does not settle it.) Payload
offsets below exclude the report id, as elsewhere.

    [0]     0xFD          write
    [1]     slot id       1..16 keys, 17.. knob actions
    [2]     layer + 1
    [3]     type          1 keyboard, 2 media, 3 mouse
    [4..]   payload

**Keyboard** — `[0, count]`, then `count` three-byte entries `[0, 0, code]`.
Modifiers are *not* a bitmask: each one is its own entry with a code in
`0xF1`–`0xF8` (Ctrl, Shift, Alt, Win, then the right-hand four). So `Ctrl+A`
costs two entries, and the 18-entry ceiling counts them.

**Media** — `[0, 2, 0, 0, low, 0, 0, high]`.

**Mouse** — a 17-byte block: `[0]=1`, `[1]=4`, `[4]` modifier (`0xF1`/`0xF2`/`0xF3`),
`[7]` button bitmap, `[10]` dx, `[13]` dy, `[16]` wheel delta. **Drag is not
supported.**

Each binding is followed by a single `FD FE FF` terminator — no `AA AA`
separators.

**Reading** — `0xFA` works, and the reply mirrors the write byte for byte with
`0xFA` in byte 0, which makes the decoder the encoder read backwards:

    [0]     0xFA
    [1]     slot id
    [2]     layer + 1
    [3]     type
    [4]     ?             0x00 on some slots and 0x01 on others, on a pad whose
                          records are all factory defaults. Not the count.
    [5]     count
    [6..]   count three-byte entries, [0, 0, code]

Note that the count is at byte **5** here and at byte **9** in the Standard
format's record. A decoder written for one silently misreads the other: byte 9 in
an Alternative B record is the third byte of the second entry, so a two-entry
macro decodes as a plausible-looking count and the whole thing goes wrong
quietly. Read the dialect first.

Modifiers have to be re-gathered on the way back in: each `0xF1`–`0xF8` entry
sets a bit that then applies to the keycode entry following it.

Addressing a read needs care — see the `readAs` note under [Commands](#commands).
`FA 16 3` yields 16 records and stops; `FA 25 0` yields all 25.

**Lighting** — present, and per-key. See
[Per-key RGB](#per-key-rgb-alternative-b). The earlier statement that no LED
command and no read command were known for this dialect was true of what had been
found, not of the hardware.

Slot numbering differs too — 16 keys rather than 15, so knob actions begin at
slot **17**, not 16. Slot 1 is the **top-left** key, running left to right then
top to bottom, with the knobs along the right-hand side — confirmed by lighting
keys one at a time and looking.

### ch57x-2 (1189:8890)

Ported here from ch57x-keyboard-tool's `k8890.rs` and **not verified against
hardware**. A second implementation also describes it:
[visiuun/VMacropad](https://github.com/visiuun/VMacropad) (MIT), a resident
Python driver that targets this device by default.

Same 65-byte framing and report id `0x03`, but the command byte is **per key**
rather than a fixed `0xFE` with a slot argument. VMacropad's action ids are
`[1, 2, 3, 13, 15, 14]` — three keys, then three knob actions.

    [action, 1, 1, 0, mod, 0]         key, first of two messages
    [action, 1, 1, 1, mod, code]      key, second
    [action, 2, low, high]            media
    [action, 3, button, 0, 0, wheel, mod]   mouse
    [0xB0, 0x08, mode]                LED — 0xB0 is the command itself here
    [0xAA, 0xAA]                      VMacropad names this "save to flash"
    [0xA1, layer]                     **select the active layer**

**As implemented here**, following `k8890.rs`:

    [0xFE, layer+1, 0x01, 0x01, 0, 0, 0, 0]        start, before every binding
    [slot, (layer+1)<<4 | kind, count, index, mod, code, 0, 0]   one per press
    [slot, (layer+1)<<4 | 0x02, low, high, 0, 0, 0, 0]           media
    [slot, (layer+1)<<4 | 0x03, buttons, dx, dy, wheel, mod, 0]  mouse
    [0xAA, 0xAA, 0, 0, 0, 0, 0, 0]                 finish, no FD FE FF

The layer sits in the **high nibble** of byte 1, with the macro kind in the low
nibble. A keyboard binding is sent as one message per press, preceded by an extra
empty `(0, 0)` press that the reference explains only as *"for whatever reason
empty key is added before others"*. At most **5 presses**, and **no inter-step
delay** at all. Keys are 1–12; knob actions start at 13.

Where references disagree, this follows `k8890.rs`, which
[soyunomas/macroknob](https://github.com/soyunomas/macroknob) (MIT, Go,
independently researched with the hardware) confirms byte for byte:

    [0x03, 0xFE, 0x01, 0x01, 0x01]                 start
    [0x03, slot, 0x11, 0x01, 0x00, 0x00, 0x00]     the empty press
    [0x03, slot, 0x11, 0x01, 0x01, mod, keycode]   the real press
    [0x03, 0xAA, 0xAA]                             finish

`0x11` there is `(layer+1) << 4 | kind`, so VMacropad's bare `kind` is the
outlier. macroknob also confirms slot ids — keys from `0x01`, knob at
`0x0D`/`0x0E`/`0x0F` — and reports the config endpoint on **interface 1**
(`0x02 OUT`), not interface 0 as on ch57x-1.

| | k8890.rs / macroknob | VMacropad |
|---|---|---|
| keyboard byte 1 | `(layer+1)<<4 \| kind` | `kind` alone |
| LED sub-command | `0xB0 0x18 <mode>` | `0xB0 0x08 <mode>` |
| LED finish | `AA A1` | `AA AA` |

### lctech (1189:8890, "LCKEY")

Decoded from LCTECH's own configurator, **LCSKB 1.23.12.13** (艾尔赛 / Shenzhen LC
Technology), which a user obtained from their seller together with the product
sheet for a *3-button custom keyboard with LCD*: three keys, one knob, a 0.96"
screen. The facts below were read out of the binary; none of its code is used, and
it is not redistributed here.

It looks for `1189:8890` and opens the path containing **`mi_01` — interface 1**.
It uses hidapi and only ever writes: there is no read and no commit. Each binding is
one 12-byte output report, **with no report id**:

    [0]     type     1 key, 2 media, 3 mouse   (6 = factory reset)
    [1]     layer    1..3
    [2]     slot     keys 1..9; knob k, action a -> 101 + 3k + a
                     (actions ccw, press, cw — the configurator's ←, ^, →)
    [3]     0
    [4..11] payload

| Type | Payload |
|---|---|
| key | `[modifiers, 0, usage, 0, 0, 0, 0, 0]` — a plain HID keyboard report, so **one combination per key**, never a sequence. Modifier bits are standard (Ctrl 1, Shift 2, Alt 4, Win 8); the keycode is the HID usage. |
| media | a 32-bit little-endian **bit mask**, not a usage code: prev 0, next 1, play/pause 3, mute 4, vol+ 7, vol− 8, mail 14, calculator 15, "file explorer" 16, "explorer" 18 |
| mouse | `[buttons, 0, 0, wheel]` — left 1, right 2, middle 4; wheel ±1 |
| reset | `[6, 0 …]` — layer and slot unset. The app never sends it. |

The app matches "file explorer" to My computer (`0x194`) and "explorer" to Browser
home (`0x223`) by name alone; those two are the least certain mappings here.

The factory reset is the only destructive command in the format, and it is not a
bootloader command. Nothing in LCSKB sends `0xEF`.

Two things this settled. It explains issue #3: that "LCKEY" declares no report
ids, so the report-id-3 writes every other format uses were refused by Chrome
before they left the browser. And it shows that for a report-id-less device the
first data byte is **not** necessarily `0x03`: LCTECH's messages begin with their
type. The app now moves `0x03` into the data only for the ch57x formats, and that
heuristic is itself still unconfirmed on hardware.

### But the vendor software for 8890 uses the ch57x-1 format

[EScripts-content/mini-3key-configurator](https://github.com/EScripts-content/mini-3key-configurator)
documents `1189:8890` from **decompiled official software** — a C# `FormMain.cs`,
so a different vendor application from the Qt one behind ch57x-1 — and describes
something else entirely:

    Report ID 0x03, 65 bytes, UsagePage 0xFF00, Usage 0x0001
    [0x03, 0xFE, slot, layer, type, delay_lo, delay_hi, 0, 0, 0, count, mod, code, …]
    type: 0 none, 1 basic, 2 multimedia, 3 mouse, 8 LED

That is the **ch57x-1 layout**, with two differences: the layer is zero-based
rather than 1-based, and the delay is inline at bytes 5–6 instead of a separate
type-5 record. It agrees on slot ids (keys from 1, knob 13/14/15) and notes that
*older firmware reported the knob at 23/24/25*.

So `1189:8890` has two mutually exclusive descriptions, both credible: two
open-source tools use the `k8890` framing, while the manufacturer's own software
uses the ch57x-1 framing. The likeliest explanation is firmware variation — the
23/24/25 note is evidence that these devices are not uniform.

**This tool does not guess.** The format selector in the UI lets you send any
implemented format to any device, so an 8890 owner can try `ch57x-2` and then
`ch57x-1` rather than being stuck with one guess. If you own one, please report
which works.

Because of that LED disagreement — and because this dialect's lighting is
mode-only with no colour — lighting is left disabled here rather than shipping a
guess on top of a guess.

Two other commands are new information.

`0xA1 <layer>` **selects the live layer from the host.** That is ch57x-2 only.
**Tested and rejected on ch57x-1:** `03 A1 00` through `03 A1 03` were sent to a
`1189:8842` with seven seconds between each, watching the layer indicator LEDs
and pressing keys. Nothing changed. The two `0xA1` constants in the ch57x-1
vendor binary are inside `Widget::Widget()`, so they are UI values rather than
protocol, which agrees. On ch57x-1 the live layer really can only be changed with
the button on the case.

And `0xAA 0xAA`, which ch57x-keyboard-tool treats as an opaque separator, is a
**flash commit** in VMacropad's naming. That is a better mental model for why
ch57x-1 sends it around `FD FE FF`, though the exact semantics there are still
unconfirmed.

Reported hardware for this dialect: 6 keys and 1 knob in a 3×2 grid, and
**single-layer — no layer button on the case** ([johnnyhuy's
config](https://github.com/johnnyhuy/ch57x-keyboard)). That independently matches
the 6+1 grid inferred in the table above.

### What the vendor software tells us

Two builds of the vendor application were examined. Their device tables, decoded
straight out of `.data`:

    2023 build:  8842 8840 8830 8831 8832 8833 8850         vendor 1189
    2025 build:  8842 8840 8830 8831 8832 8833 8850 8851    vendor 1189

So `8851` is a supported product the earlier build did not know about, and — the
useful part — **neither build supports vendor `0x514C` at all.** The vendor
software handles all of its devices through one code path, which is good evidence
that every `1189:88xx` product above speaks ch57x-1.

It also means the vendor application cannot be a source for the ch57x-3 dialect.
`514C` devices ship with different software, and the only public description of
that dialect is ch57x-keyboard-tool's implementation.

## Commands

| Byte 0 | Meaning |
|---|---|
| `0xFA` | read stored records |
| `0xFB` | identify layout |
| `0xFC` | **set hardware variant** — see the hazard section |
| `0xFD` | commit, sent as `FD FE FF` |
| `0xFE` | write a record |
| `0xAA` | separator, sent as `AA AA` |
| `0xEF` | enter firmware update — never send this |

`0xEF` puts the CH57x into its bootloader. There is no published firmware image
for this board, so there is no way back. Nothing in this project emits it.

## Record layout

Writes and reads share one layout. Only byte 0 differs — `0xFE` going out,
`0xFA` coming back — which is what makes lossless round-tripping practical.

    [0]      0xFE / 0xFA
    [1]      slot id
    [2]      layer, 1-based
    [3]      type: 1 keyboard, 2 media, 3 mouse, 5 delay, 8 LED record
    [4..8]   0
    [9]      step count, or mouse action, or LED flag
    [10..]   payload

This is the **Standard** format's layout. Alternative B uses the same idea with
different offsets — count at byte 5, three-byte entries from byte 6 — and its
lighting record is a different shape again. Everything in this chapter is about
Standard unless it says otherwise.

### Slots

    1..15     keys
    16..24    knob actions, three per knob: ccw, press, cw
    0xB0      the LED / global record

A model with fewer keys simply leaves the higher key slots unused; a 12-key unit
never touches slots 13–15.

Alternative B shifts all of this up by one, because it has a sixteenth key:

    1..16     keys
    17..25    knob actions, three per knob: ccw, press, cw
    0xB0      the LED / global record

### Which slot is which control, on a 4x4

Measured, not inferred. Every slot on a `514c:8850` with 16 keys and 3 knobs was
bound to a distinct character and then pressed, with the results read off the
screen:

| Slots | Control | Typed |
|---|---|---|
| 1–16 | the keys, left to right and then down | `a`–`p` |
| 17, 18, 19 | knob 1 — ccw, press, cw | `q` `r` `s` |
| 20, 21, 22 | knob 2 — ccw, press, cw | `t` `u` `v` |
| 23, 24, 25 | knob 3 — ccw, press, cw | `1` `2` `3` |

So the grid is numbered in reading order, and the knob slots run in the same
`ccw, press, cw` order as ch57x-1. Both directions of travel are separately
bindable, and so is the press, on all three knobs including the large one.

On this unit the knobs are a vertical column down the right-hand side with the
largest at the bottom, which makes **knob 1 the top knob, not the leftmost**.
A layout report asking "is knob 1 the leftmost?" has no answer on a pad shaped
like this one.

> **A trap when reading these results off a screen.** The first run of this test
> reported `w a x` where `w x y` was expected, which looks exactly like a
> firmware quirk aiming a knob at slot 1. It was the text editor's word
> completion turning `wxy` into `wax`. Bind knobs to digits, which no editor
> completes into anything.

### A byte in the key record that does not matter

The vendor writes `01` at `[4]`, between the record type and the entry count.
This tool writes `0` there. All 24 of the slots it wrote were then pressed and
typed the right character anyway, so whatever `[4]` is for, the firmware does
not need it. Worth knowing before anyone spends time on it: a capture that
differs from this tool's output by that one byte is not evidence of a bug.

### Payloads

**Keyboard** — `[9]` is the step count, then `(modifiers, keycode)` pairs from
`[10]`, up to 18. Modifiers are the standard HID bitmask (`0x01` LeftCtrl through
`0x80` RightGui); keycodes are standard HID usage IDs. A single modifier-only
step is written with count `0` so it can combine with a following key.

**Media** — `[9]` is 0, then the 16-bit consumer usage little-endian at `[10]`.

**Mouse** — `[9]` is the action: `0x01` click, `0x03` wheel, `0x05` move or drag.
`[10]` is a modifier, `[11]` buttons, `[12]`/`[13]` dx/dy, `[14]` wheel delta.
Note that this device *reports* `0x04` for a wheel binding on read while
accepting `0x03` on write.

**Delay** — a separate record of type 5 with the delay in ms little-endian at
`[4]`. Maximum 6000.

**Empty** — a key that does nothing is stored as type 1, count 1, pair `(0, 0)`.

### Programming sequence

Per slot: the record, then optionally a delay record, then `AA AA`, `FD FE FF`,
`AA AA`.

## Reading

> **Independently confirmed twice.** [Palanx/CH57x-Whisperer](https://github.com/Palanx/CH57x-Whisperer)
> (no licence stated — read for facts, no code taken), a native macOS tool for
> `1189:8840`, decodes replies at the same offsets: `[1]` is `0xFA`, `[4]` the
> type, pairs from `[11]`, media as `[11] | [12] << 8`, mouse modifier at `[11]`,
> buttons `[12]`, wheel `[15]` — all matching this document once the report id is
> accounted for. It also agrees on the 18-accord and 6000 ms limits and on the
> `AA AA` / `FD FE FF` / `AA AA` finish.
>
> And [PollRobots/ch57x-programmer](https://github.com/PollRobots/ch57x-programmer)
> (MIT), a separate browser-based tool, arrives at byte-identical read buffers —
> `[0xFB, 0xFB, 0xFB]` and `[0xFA, buttons, encoders, layer]` — and parses replies
> with slot at `[1]`, layer at `[2] - 1` and type at `[3]`. Its ch57x-1 write path
> matches this document too, header for header. Two independent reconstructions
> agreeing is worth more than either alone.

`0xFB` — send `FB FB FB`. The reply carries the key count and knob count. It
doubles as a cheap identity check: a device that answers with a plausible layout
speaks this protocol, whatever its vendor id claims. Worth doing before any write,
because plenty of unrelated hardware exposes a vendor HID collection on usage page
`0xFF00` and would happily accept bytes it does not understand.

`0xFA` — send `FA <keys> <knobs> <layer>`. The device streams one record per
slot. **Layer 3 returns its records out of order**, so key on the slot byte in
the reply rather than on arrival order.

`0xFA` does not report inter-step delays.

`0xFA` *does* report backlight state on the pads that have per-key colour:
`FA B0 <layer 0-2>` answers with the stored record. The claim that it does not
came from the Standard format, where it holds. See
[Per-key RGB](#per-key-rgb-alternative-b).

**The geometry a read is addressed to is not the geometry the pad reports.** A
`514c:8850` answers `0xFB` with 16 keys and 3 knobs, then gives up 16 records for
`FA 16 3` and all 25 for `FA 25 0`. The firmware counts `keys + 3*knobs` and does
not care how the total is split; the 12-key, 4-knob SikaiCase shows the same
quirk from the other direction. Hence `readAs` in the layout table.

## A newer hardware generation exists

Vendor software dated mid-2025 carries UI elements this protocol has no room for:
keys `K16`–`K27`, a `_BK` variant of each (per-key backlight), swipe gestures, a
free colour picker, and a delay field per macro step rather than one per binding.

None of it applies to the hardware documented here, and this project does not
attempt it. It is recorded only so that anyone finding those strings knows they
belong to later devices, not to a gap in this implementation.

## Limits

There is **no shared macro pool**. Every control on every layer owns an
independent fixed-size record, so unlike QMK/VIA there is no total budget to
exhaust — every key can hold a maximum-length macro at once.

| | |
|---|---|
| Layers | 3 |
| Controls | keys + 3 per knob (e.g. 18 on a 12+2) |
| Bindings | controls × 3 layers (54 on a 12+2) |
| Steps per keyboard binding | **18** |
| Inter-step delay | 0–6000 ms |

The record has 40 payload bytes after its 10-byte header, which is room for 20
`(modifier, keycode)` pairs, but the firmware keeps only 18. Retail listings for
these keypads state the same figure — *"could enter max 18 characters one key"* —
so the limit is deliberate, not an artefact of how the record is packed.

**Overshooting is silently truncated.** Measured on a `1189:8842` by writing
sequences of 16, 18, 19, 20, 22 and 27 steps and reading each back:

| Steps written | Count byte read back | Pairs actually stored |
|---:|---:|---:|
| 16 | 16 | 16 |
| 18 | 18 | 18 |
| 19 | 19 | **18** |
| 20 | 20 | **18** |
| 22 | 22 | **18** |
| 27 | 27 | **18** |

The device stores the count byte verbatim while dropping every pair past the
18th, so the record claims a length it does not hold.

On replay this turns out to be harmless: a 20-step macro written as `a`..`t`
types `abcdefghijklmnopqr` — 18 characters, nothing after. The firmware walks the
stored pairs and ignores its own count byte. So the practical answer is that a
too-long macro comes out truncated, not garbled.

A writer should still clamp to 18, so the stored record stays consistent with
itself and any tool reading the configuration back sees the truth.

## Hardware geometry

Slot ids run **up each column from the bottom-left** — the corner furthest from
the knobs, where the key matrix begins:

    slot  4   slot  8   slot 12     <- top row, nearest the knobs
    slot  3   slot  7   slot 11
    slot  2   slot  6   slot 10
    slot  1   slot  5   slot  9     <- bottom row

So `slot = column * 4 + (4 - row)`, with row counted from the top. Reading order
left-to-right, top-to-bottom is therefore `4,8,12 / 3,7,11 / 2,6,10 / 1,5,9`.

The vendor's own printed manual corroborates this. Its software draws the pad
**rotated 90° clockwise** — knobs on the right, so a 3-wide by 4-tall grid appears
as 4-wide by 3-tall — and numbers those cells 1..12 in reading order. Apply that
rotation to the formula above and the two numberings are identical, cell for cell.
The vendor's key numbers *are* the slot ids.

**Layers are switched on the hardware,** not over the wire: a button on the left
edge of the case cycles them, the indicator LEDs beside the knobs show which is
live, and they flash once on each press. There is no command to change the active
layer.

Knob 1 (slots 16–18) is the **left** knob. Verified on hardware — it is not
something you can infer from a config where both knobs are bound to volume.

### One rule, two pads

Held with its knobs **on the right**, this pad numbers its keys row by row from
the top-left: `1 2 3 4 / 5 6 7 8 / 9 10 11 12`. That is the vendor manual's view
above, and it is the same numbering as "up each column from the bottom-left" seen
with the knobs on top.

A second, unrelated pad agrees. A 6-key, 1-knob `1189:8890`, whose keycaps are
printed to be held 3 wide with the knob on the right, reads `1 2 3 / 4 5 6` held
that way — established from three separate runs by @wtown42
([#4](https://github.com/jvspier/macropad-rebind/issues/4)) that all agree. In the
app's knob-on-top frame that is a 2×3 grid, not the 3×2 the app had assumed, and
the layout now opens rotated to how it is meant to be held.

Two pads is a pattern, not a law. The other shapes are still unverified, and the
orientation control remains the way to correct one.

## Lighting

The entire lighting interface is one byte: `(colour << 4) | mode` at offset 11 of
the LED record.

    03 FE B0 <layer+1> 08 00 00 00 00 00 01 00 <code>
    03 FD FE FF

Two divergences are worth knowing if lighting ever refuses to update.

PollRobots/ch57x-programmer terminates the LED write with `FD F0 FF` rather than
`FD FE FF`, while using `FD FE FF` for key bindings as here.

And CH57x-Whisperer sends a **read preamble** before every LED write — a `0xFB`
device-type query, then a `0xFA` read of each of the three layers — before the
`0xFE 0xB0` record. Neither is needed on a `1189:8842`, where the plain write
works, but a preamble that reads before writing is the kind of thing an author
adds after finding that lighting otherwise fails to stick.

Colours 1–7 are red, orange, yellow, green, cyan, blue, purple. The LEDs are
genuinely RGB. All six modes observed on hardware:

| Mode | At rest | On keypress |
|---:|---|---|
| 0 | all off | nothing |
| 1 | all keys lit, configured colour | nothing |
| 2 | all off | wave lights every key in turn, monochrome |
| 3 | all off | the same wave, reversed |
| 4 | all off | the pressed key alone lights, configured colour |
| 5 | all keys lit white | nothing |

Mode 5 is equivalent to colour 0 with mode 1 — two encodings for steady white.

That byte **selects** a firmware effect; it cannot describe one. There is no way
to author a new mode without replacing the firmware.

The colour nibble only decodes **1–7**. Values 0 and 8–15 all render white, so
white is available with any mode — not only via mode 5. Confirmed on hardware in
press mode: colour 0 with mode 4 leaves the pad dark and lights the pressed key
white. Mode values 6–15 do nothing at all.

Note that mode 4 lighting only the pressed key proves the firmware addresses LEDs
individually. The capability is there; the protocol simply never exposes it.

Modes 2 and 3 are the same keypress-triggered wave in opposite directions, and
both are **monochrome**: the wave takes the single configured colour.

### Per-key colour: not found

The hardware can address keys individually — the press effects prove it, and a
wrong variant setting lights only the first N keys — but no way to reach that from
the host has been found. Seven mechanisms were tried on a `1189:8842` and all
were ruled out:

| Hypothesis | Result |
|---|---|
| Byte 9 is a count, as for key macros — 12 `(00, colour)` pairs | first pair's colour applied to every key |
| Byte 10 is a key index — 12 `(key, colour)` pairs | first pair's colour applied to every key; index ignored |
| Per-key LED slots at `0xB1`–`0xB4` beside the global `0xB0` | no effect |
| Mode values 6–15 | no effect |
| Colour values 0 and 8–15 | all render white |
| RGB triplets in the 38 spare record bytes (12 keys × 3 fits) | no effect |
| The shock/shock2 animations being multi-hue | monochrome, both directions |

And the vendor software has no path for it either, which settles the question.
The 2023 build contains `pushButton_K1_BK` through `K15_BK` — per-key backlight
buttons, one per key. It looks exactly like per-key colour support. Those strings
are referenced in precisely one function, `Ui_Widget::setupUi`, which is where Qt
assigns object names. **No handler reads them.** They are inert widgets. The only
LED function in the binary is `SetRgb_Led_Key(int)`, whose argument indexes the
mode/colour palette rather than a key, and which writes one byte into the single
global LED record.

So per-key colour is **absent from this firmware generation**, not merely
undiscovered. The 2025 build extends those buttons to `K27_BK` and grows the
palette from 7 entries to 25, but that belongs to later hardware — this firmware
decodes four bits of colour and only values 1–7, measured.

> **Scope.** All of the above is about `1189:8842` and the Standard format, where
> it still holds. It is not true of the hardware generation below. The reasoning
> that led here — inert `_BK` widgets, a single `SetRgb_Led_Key(int)`, a nibble of
> colour — was sound for the pad it was done on and wrong as a general claim, and
> it is left standing because the next person to read the same binary will reach
> the same place. See [Per-key RGB](#per-key-rgb-alternative-b).

### Why a pad can still show several colours at once

The firmware drives LEDs individually — mode 4 lights exactly one key, and the
wave modes light keys one at a time. So per-key state exists inside the firmware;
it is only the *host* that has no way to address it — on `1189:8842`. On the
hardware below, it does.

## Per-key RGB (Alternative B)

Verified on a `514c:8850` with 16 keys and 3 knobs, December 2025. Captured from
the vendor configurator with `usbmon` while it repainted the pad live, then
reproduced byte for byte against the same pad, and then again from the bytes this
app generates.

Nothing about this resembles the Standard format's lighting. It is a different
command, a different record, 24-bit colour instead of a nibble, and the layer
byte counts from a different base.

### Writing

    03 FE B0 <layer 0-2> <mode>  <R G B> x16 keys  <R G B> x3 knobs
    03 FE B0 ...                 (the next layer)
    03 FE B0 ...                 (and the next)
    03 FD FE FF                  commit, once, after the last layer

64-byte reports to interface 0, report id `0x03`, endpoint 4 OUT. The record runs
to 61 bytes (`4 + 19*3`) and the rest is zero padding.

### Reading

    03 FA B0 <layer 0-2>    ->   03 FA <mode>  <R G B> x16  <R G B> x3

### Three things that are easy to get wrong

**Write every layer, every time.** The mode byte must be non-zero on all three
layers, not just the one being edited. Mode `0` is off, and the host has no way
to ask which layer the pad is currently showing — the layer button is on the
keypad itself. The vendor software writes the real mode to the layer it is
editing and `0` to the others, which is correct *for it* because it tracks the
layer; copied to a host that does not, it leaves the pad dark whenever the pad
happens to be showing one of the other two. That single byte accounts for a long
run of writes that stored and read back perfectly while nothing lit up, and
plausibly for why the owner of this pad had never seen its backlight at all.

**The layer byte is 0-based here and 1-based in a key record.** Both were
checked against the same pad. They really do differ.

**The colour is plain 24-bit RGB.** The vendor binary is full of `LED_color_1`
through `LED_color_56` and masks colour nibbles in `SetRgb_Led_Key`, all of which
reads like a palette index and is not — those are its own swatch list. Only the
`usbmon` capture settled it.

### Modes

Six, `0`–`5`. The vendor names none of them — its UI says "LED Mode" six times
and its binary has `LED_Mode_0` through `LED_Mode_5` — so these were identified
by watching a 514c:8850.

| Mode | What it does | Uses the stored colours? |
|---|---|---|
| `0` | Off | — |
| `1` | Steady per-key colour | yes |
| `2` | Lights the key you press | yes |
| `3` | Ripples outward from the key you press | yes |
| `4` | Rainbow snake running through the keys | no |
| `5` | Colour gradient shifting across the rows | no |

The split matters more than the names. `2` and `3` are **reactive**: they light
on a key press and use the per-key colours from the record, so the palette you
set is what you see. `4` and `5` generate their own colours and ignore the
record's — the colours are still stored and return when you select `1`, `2` or
`3`, but they are not what is on the keys. Assuming every animated mode
overrides the palette, which is the natural guess, is wrong for half of them.

### The knob triplets

The record carries three triplets after the sixteen key triplets, where the
vendor software puts a knob colour — one per knob, not one per knob *action*. On
this pad they are accepted and discarded: write `FF 00 00` and the pad stores and
reports `00 00 00`, confirmed by reading straight back. So this app still sends
them, because the captured format has them and a pad that does use them should
get them, but offers no control for a colour that provably does nothing.

### The pad stops redrawing, and only a power cycle fixes it

Measured repeatedly on the 514c:8850, with a webcam pointed at the keypad
so the display itself was the evidence rather than a read-back.

After a while the pad stops repainting. Writes are still acknowledged, the
records still store, `0xFA B0` still reads them back exactly as written, key
bindings still work — and the keys keep showing whatever they were showing.
Pressing the pad's own layer button does not help: with three layers holding
three different stored colours, the display did not change for any of them.
So it is not reading from storage at all in this state.

Nothing sent over USB brings it back. Tried and failed, each verified by
camera: a plain write, a key-record preamble first, 64-byte reports instead
of 65, `0xFB` first, a `0xFA B0` read first, the vendor's pattern of mode `0`
on the non-edited layers, a doubled commit, and the all-zero wake-up report.
Only unplugging it works, which suggests the LED controller needs its power
cycled rather than its state rewritten.

What it is **not**, each ruled out by experiment:

- Not read-related. 25 consecutive writes all repainted, including ten with
  a `0xFA B0` read before each.
- Not the report length. 64- and 65-byte framing both repaint.
- Not the key-record preamble. Writes with and without it both repaint.
- Not the mode byte. Mode `1` on all three layers repaints fine.
- Not a USB re-enumeration. The device number is unchanged across a wedge.
- Not something the host sends. A `usbmon` capture of the browser connecting
  and writing shows only interrupt-OUT transfers, no control transfers, every
  one completing with status `0` — byte for byte what a working write sends.

A trigger has not been found. It survived 25 writes in one run and died after
a handful in another. Treat it as a firmware fault in this hardware.

**The practical consequence for anyone writing a tool: a write being
acknowledged tells you nothing about whether the keypad lit up.** Neither does
reading the record back — it will match perfectly while the keys sit there
unchanged. Those two checks are the obvious ones and both are blind to this.
The only honest verification is to look at the keypad.

### What is still unknown

- Whether `0xFC` means anything to this pad. Not sent, and not worth guessing at.
- Whether pads with 16 keys and fewer than 3 knobs use the same 19 triplets.
  The record length is fixed at 19 here regardless of how many knobs the pad
  reports, which is what the vendor sends.
- Whether the preamble matters. The vendor sends a key record before the LED
  records; this app does not, and the write works without it. CH57x-Whisperer's
  read preamble is a separate thing again — see above.

### Against PR #175

`skarard`'s PR #175 to `kriomant/ch57x-keyboard-tool` describes a 16-key variant
with `NUM_KEY_SLOTS = 16`, a base-colour triplet in the header, and modes named
`0=Off, 1=Static, 2=Reactive, 3=Ripple, 4=RainbowRows, 5=RainbowCols`.

**Its mode list is right.** Each was since watched on a real 514c:8850 and they
line up: `2` is reactive, `3` ripples, `4` and `5` are rainbows. Credit where it
is due — that list was correct before anyone here had checked one.

**Its record shape is not**, at least on this unit: this pad takes 19 triplets
with no base-colour triplet in the header, and wants mode `01` for a static
per-key colour. Either the variant it documents is genuinely different hardware,
or the header was inferred rather than captured.

That has a visible consequence. A colour change arriving **while a wave is still
running** leaves the keys it has already passed holding the old colour and the
rest taking the new one, so the pad shows two colours simultaneously.
Reproduced deliberately: set mode 2, press keys continuously, and flip the colour
every 250 ms — a wave was observed changing from red to green partway along its
own sequence.

This is what a one-off multi-colour sighting during development turned out to be,
and it is worth knowing because it looks exactly like per-key colour working. It
is not: the pad is showing the seam between two global settings, not twelve
independent ones. A single key appearing yellow fits the same mechanism — one RGB
LED with both its red and green channels driven — though that specific case was
not reproduced on demand.

Practical upshot for a writer: don't send lighting changes in quick succession.
Set the colour once and let the effect run.

## Physical gotcha: C-to-C cables

Many of these keypads omit the USB-C CC pull-down resistors. Without them a
**C-to-C cable will not enumerate the device at all** — no power, nothing on the
bus, nothing to talk to. An A-to-C cable works. Noted in
[IISweetHeartII/brightdata-mini-keypad](https://github.com/IISweetHeartII/brightdata-mini-keypad)'s
device check, and worth ruling out before any protocol debugging: it presents
identically to dead hardware.

## Can the firmware be dumped?

No. Not usefully, and not safely on a device you rely on.

Reaching the WCH ISP bootloader means sending `0xEF`. Once there, the protocol
([documented by frank-zago/isp55e0](https://github.com/frank-zago/isp55e0/blob/master/protocol.txt))
offers these commands:

| Opcode | Command |
|---|---|
| `0xA1` | read chip type |
| `0xA2` | reboot |
| `0xA3` | set XOR key |
| `0xA4` | code flash erase |
| `0xA5` | code flash write |
| `0xA6` | verify flash |
| `0xA7` | read config (bootloader version, chip UID, config bits) |
| `0xA8` | write config |
| `0xA9` | data flash erase |
| `0xAA` | data flash write |
| `0xAB` | **data flash read** |

**There is no command to read program flash.** `0xA6` re-encrypts what you send
and compares it internally, returning only pass/fail — so it leaks nothing beyond
a single bit per attempt, and it operates on blocks rather than bytes, which rules
out using it as a practical oracle.

`0xAB` does read *data* flash, which is where the key configuration lives. But
that is the same information `0xFA` returns over HID, in a structured form, with
no need to leave the application firmware at all.

So the only routes to the actual firmware are physical: desolder and read the die
with a programmer, past whatever read-protection the vendor set. Not worth it, and
the payoff would be reversing tens of kilobytes of MCU code to look for a feature
that may not be implemented.

**And the risk is asymmetric.** `0xA2` does reboot cleanly out of the bootloader,
so entering ISP is not automatically fatal. But there is no published firmware
image for this hardware — so if anything goes wrong while you are in there, the
keypad is finished, with nothing to restore. Nothing in this project sends `0xEF`.

## Hazard: 0xFC is not a lighting command

`0xFC` declares which hardware variant the keypad is:

    03 FC FC <key count> <knob count>

The firmware recognises fifteen combinations and nothing else: `(0,0) (2,0)
(3,1) (4,0) (4,1) (5,0) (6,0) (6,1) (6,2) (9,2) (9,3) (11,3) (12,2) (12,3)
(15,3)`.

Send the wrong pair and the firmware drives only that many keys. A 12-key pad
told `(3, 1)` lights three keys and ignores the other nine. It looks exactly like
broken hardware.

Key bindings survive — only the declared geometry changes. Recovery for a 12+2
unit is the correct variant, then a fresh LED record, then a commit:

    03 fc fc 0c 02
    03 fe b0 01 08 00 00 00 00 00 01 00 11
    03 fd fe ff

`0xFC` must not be sent alone. Pause ~200 ms, rewrite the LED record, commit,
then re-read the device. Sending it bare leaves the lighting half-configured.

## Grid shapes by model

The full list, and which shapes have been confirmed on real hardware, is the model
table in the [README](../README.md#verified-models). It is generated from the
app's own layout list and a test fails if the two drift apart, so it is kept
there rather than copied here — this table used to be a copy, and it went stale.

## Credits

Write-side byte layout cross-checked against
[kriomant/ch57x-keyboard-tool](https://github.com/kriomant/ch57x-keyboard-tool)
(MIT, © 2023 Mikhail Trishchenkov), whose unit tests carry vectors verified
against USB captures. This project's tests assert against those vectors.