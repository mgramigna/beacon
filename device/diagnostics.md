# Standalone failure diagnostics

The board can collect evidence without a computer attached. `beacon_diagnostics.py`
keeps the last eight completed fetch observations in RAM and two bounded records
in `microcontroller.nvm`:

- **Incident:** the latest observation from the most recent sustained failure
  (at least three consecutive rejected fetches). Healthy operation, recovery,
  and restarting the application do not intentionally erase this record.
- **Checkpoint:** the latest persisted observation, including recovery or healthy
  operation. This is not a full request log.

No credentials, settings, SSIDs, IP addresses, headers, response bodies, or raw
exception text/arguments are stored or printed. Fields are numbers or fixed
allowlisted codes. Display behavior, snapshot validation, retries, and Wi-Fi
recovery are unchanged. There is no automatic reboot.

## Deploy from your computer

Pull the changes onto the computer that will connect to the board, then follow
[USB deployment](README.md#deploy-over-usb). Deploying the application does not
require changing the CircuitPython UF2 or existing settings. Deployment includes
`beacon_diagnostics.py` and preserves `settings.toml`.

From the repository root:

```sh
python3 device/check.py
device/deploy.sh
```

The script defaults to `/Volumes/CIRCUITPY` on macOS. Use `CIRCUITPY_VOLUME` only
if your mount differs. Keep the existing safe power/wiring setup; do not change
panel wiring while powered. This starts the ordinary production application,
which makes authenticated production requests.

### Short initial acceptance

Connect the serial monitor and look for:

```text
BEACON_DIAGNOSTICS version 1 storage ready
```

The first blank deployment will show `incident none` and `checkpoint none`.
Confirm normal `BEACON_FETCH ACCEPTED` lines and all three screens. If storage is
not `ready`, share the diagnostic status rather than clearing or reformatting NVM.

For a persistence check, let the application run successfully for at least an
hour. A completed fetch at or after one hour produces the first healthy
checkpoint. Then restart it and run the retrieval commands below: the checkpoint
should still be present. This is a hardware acceptance check, not something host
tests can establish. Leave the application running standalone afterward to catch
the real incident.

## Retrieve after the next failure

You **do not need to keep the computer connected while waiting for the problem**.
If practical, let the board remain in the failed state for at least five minutes
before resetting or disconnecting it. Persistence requires three failed fetches
and obeys the write gate described below; some failures need longer to qualify.

Connecting USB may require interrupting the board's USB power. That loses the RAM
history but should retain already committed NVM records. Attaching USB without
interrupting power preserves the current run until it is stopped, but the REPL
procedure below retrieves only persisted evidence.

On macOS, find the serial port:

```sh
ls /dev/cu.usbmodem*
screen /dev/cu.usbmodemXXXX 115200
```

Replace the path with the actual result. Press **Ctrl-C** to stop the application
and obtain the `>>>` CircuitPython prompt. This intentionally stops the display
loop; do not edit board files or settings. Run:

```python
import beacon_diagnostics
beacon_diagnostics.dump()
```

Copy the `BEACON_DIAGNOSTICS` and `BEACON_HISTORY` lines. The helper itself makes
no network requests and performs no writes. On the pinned CircuitPython 10.3.0,
ending `code.py` tears down its Python VM/heap before entering a newly initialized
REPL. Consequently, this procedure reads the saved incident/checkpoint, **not the
stopped application's RAM history**, even without a power interruption.

`dump()` includes the eight-observation RAM journal only when called inside the
same running VM that opened it. This is useful for an approved in-process probe,
not for retrieving the production application's state after Ctrl-C. The ordinary
serial `BEACON_HISTORY fetch` lines can be captured while the application runs.
`dump(saved_only=True)` explicitly reads persisted records regardless of any live
journal in the caller's VM.

Exit `screen` using **Ctrl-A**, then **K**, then confirm. Press the board's Reset
button to resume normal operation. Do not print settings, network outcomes,
headers, bodies, or exception dumps. Share only the `BEACON_*` diagnostic lines.

## Reading the evidence

Every record contains:

| Field            | Meaning                                                                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`            | Persisted-run grouping identifier. A new application run uses one more than the greatest saved identifier; runs that never save are not uniquely counted.         |
| `uptime_s`       | Observation time in seconds since the application's first controller step, not time since manufacturing or a wall-clock timestamp.                                |
| `accepted_age_s` | Seconds since the most recently accepted snapshot at this observation; `unknown` means no snapshot has ever been accepted in this run.                            |
| `failures`       | Consecutive rejected fetches in this run; successful acceptance resets it to zero.                                                                                |
| `retry_ms`       | Retry/poll wait at the observation, or `unknown` while another fetch is due/pending.                                                                              |
| `free_bytes`     | Python GC free heap after releasing the HTTP body and collecting, before allocating diagnostic records. Not native Wi-Fi heap or the request's peak memory usage. |
| `elapsed_ms`     | Completed fetch plus controller processing duration, before persistent diagnostics.                                                                               |
| `stage`          | Fixed operation classification; see below.                                                                                                                        |
| `http`           | HTTP status if available, otherwise `unknown`.                                                                                                                    |
| `wifi`           | Radio's reported connected flag (`1`/`0`), or `unknown`. `1` does not prove Internet connectivity.                                                                |
| `error`          | Exception category: `memory`, `os`, `value`, `runtime`, `other`, or `none`. No exception messages or arguments.                                                   |
| `result`         | `accepted`, `configuration`, `transport`, `framing`, `http`, `contract`, `clock`, or `unknown`.                                                                   |

Transport stages are `configuration`, `wifi`, `tls`, `pool`, `request`, `headers`,
and `body`. `tls` means constructing the verified context/loading the CA;
`request` includes DNS, connection establishment, the TLS handshake, and HTTP
work inside Adafruit Requests. **These stages do not distinguish DNS failures
from handshake failures inside `Session.get()`.** `contract` and `clock` identify
controller rejection after transport. `complete` identifies accepted data or a
completed non-200 HTTP response; `unknown` covers unavailable classifications.

The main loop also prints each latest observation as `BEACON_HISTORY fetch ...`.
RAM observations and pending writes are lost when `code.py` ends, including when
Ctrl-C transfers execution to the REPL.
The boot log prints saved evidence before starting requests. A saved observation
is historical: compare `run` identifiers before interpreting uptime values, and
do not mistake an old incident for evidence of a failure in the current run.

## Storage policy and limits

- Uses the first **112 bytes** of NVM, preserving bytes outside that region. No
  `boot.py` or filesystem remount is required; no files are appended on CIRCUITPY.
- Only an all-zero region or the recognized version is writable. Unavailable,
  undersized, foreign, unsupported-version, or corrupt storage is not formatted
  automatically. Corrupt records are decoded independently where possible.
- Successful operation checkpoints hourly. A newly qualifying incident and its
  recovery request a checkpoint. Continued failure checkpoints hourly, rather
  than on every failed retry.
- All changes coalesce behind a **five-minute minimum between write calls**, with
  an initial five-minute holdoff in every run. Pending failure evidence survives
  recovery in RAM and is written together with the recovered checkpoint. If
  multiple incidents qualify before a write, the latest qualifying incident wins.
- A failing storage write disables persistence for the run; it is not retried
  every loop. Diagnostic allocation/reporting failures are isolated from the
  production loop. These guards are best-effort, not a guarantee that a board
  with exhausted memory will continue running.
- The gate limits normal healthy operation to roughly 24 write calls/day and
  continuous flapping to at most 12/hour of application uptime. It is not a flash
  lifetime guarantee. Repeated resets before five minutes lose pending evidence.
- **NVM is still flash.** The pinned CircuitPython 10.3.0 Espressif implementation
  rewrites the whole NVM blob even for a slice assignment. Checksums detect damage;
  they do not make the two records independent or power-loss atomic. A power cut
  during a write can lose both. Healthy writes preserve the incident logically,
  not with an unconditional physical-durability guarantee.
- Only **completed fetches** are observed. A hard hang during Wi-Fi/HTTP work, an
  abrupt reset, or a controller/rendering crash before recording may leave only
  an earlier checkpoint. There is no persistent in-flight breadcrumb.
- Three failures can take longer than five minutes: configuration errors retry
  every ten minutes, and HTTP 429 can request a longer wait. Isolated failures
  remain only in RAM. Sustained failure records can be up to about an hour older
  than the most recent failed fetch.

Host checks cover retention across simulated restarts, write-call budgets,
corruption/unavailable storage, redaction, controller classification, tick wrap,
and the real entry-point loop with failing diagnostic adapters. They do **not**
verify actual NVM capacity, reset/power-cycle persistence, write latency, or
CircuitPython memory fragmentation on the physical board.

Runtime behavior was checked against the pinned source:
[Espressif NVM implementation (10.3.0)](https://github.com/adafruit/circuitpython/blob/10.3.0/ports/espressif/common-hal/nvm/ByteArray.c).
The public API is documented in [microcontroller](https://docs.circuitpython.org/en/latest/shared-bindings/microcontroller/index.html)
and [nvm](https://docs.circuitpython.org/en/latest/shared-bindings/nvm/index.html).
