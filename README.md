# Polar ECG Streamer

Live heart rate, heart rate variability and ECG from a Polar H9 or H10 chest strap, in the browser.
No installation, no account, no server: the page talks to the strap directly over Web Bluetooth.
Heart rate, RR intervals and ECG are processed in the browser only – nothing is uploaded or stored
anywhere else. The page makes no network requests besides loading its own files.

**Open the app: https://thegoog.at/polar/** (or try it without a sensor: [demo](https://thegoog.at/polar/?demo))

![Polar ECG Streamer](docs/screenshot.png)

> Not a medical device. For training and curiosity, not for diagnosis.

## What it shows

| | H9 | H10 |
|---|---|---|
| Heart rate with session average, minimum and maximum | yes | yes |
| RR intervals (tachogram) with artifact marking | yes | yes |
| HRV: RMSSD, SDNN, pNN50, mean RR over 1 / 2 / 5 minutes or the session | yes | yes |
| Poincaré plot with SD1 / SD2 | yes | yes |
| ECG, 130 Hz, on an ECG-paper grid | – | yes |

Also: battery level, automatic reconnect after a dropped link, pause and scroll back through the ECG,
CSV export (heart rate, RR intervals, raw and filtered ECG) and a printable report with ECG strips at
25 mm/s and 10 mm/mV.

## Which browser

Web Bluetooth decides where the app runs. The page must be served over HTTPS (or from `localhost`).

| Device | Browser |
|---|---|
| Windows, macOS, Linux, ChromeOS | Chrome or Edge |
| Android | Chrome |
| iPhone, iPad | [Bluefy](https://apps.apple.com/app/id1492822055) (free). Safari has no Web Bluetooth. |

On the iPhone you install Bluefy once and open the page in it – the streamer itself is not an app and
needs no developer licence. The CSV export uses the share sheet there; the print report is meant for
desktop browsers.

## Using it

1. Put the strap on and moisten the electrodes. Close other apps that are connected to it –
   by default the strap accepts one Bluetooth connection at a time.
2. Open the page and press **Connect sensor**, then pick the strap in the browser's dialog.
3. Heart rate and RR intervals start at once; with an H10 the ECG starts too.

**Demo** starts a simulated H10 so you can look around without a sensor.

**The strap is not in the list, or connecting fails?** It is almost always still connected somewhere
else – a phone app, another browser tab. By default a Polar strap accepts one Bluetooth connection at
a time. Disconnect it there and try again. If the browser says there is no Bluetooth although the
computer has it, restart the browser: Chrome only notices an adapter that was present when it started. "About the numbers and your data" at the bottom of the page
contains a connection log that shows at which step an attempt stopped.

## Run it locally

Plain static files, no build step and no dependencies.

```
node tools/serve.mjs        # http://localhost:5173
node --test                 # unit tests
```

Any static web server works. To host it yourself, copy `index.html`, `css/` and `js/` to an HTTPS site.

## How the numbers are made

**Heart rate** is the value the strap reports once per second. A value of 0 (no skin contact) is not recorded.

**RR intervals** come from the strap in units of 1/1024 s. Each interval is placed on the time axis
backwards from the moment its packet arrived.

**Which value is "the HRV"?** There is no single one. Garmin, Polar, Whoop and Oura show **RMSSD**
under that name, the Apple Watch shows **SDNN**. They are different measures, so a gap of tens of
milliseconds between the two is normal; SDNN is usually larger and grows with the window length.
Watches also measure at night or at rest – for a fair comparison lie still after waking up and use
the 2 or 5 minute window.

**Artifacts.** Chest straps occasionally miss a beat or count one twice. An interval is excluded if it
is outside 300–2200 ms or differs by more than 20 % from the median of its up to ten neighbours.
Excluded intervals stay visible as diamonds in the chart and are counted, but they are not used.

**HRV** is computed from the remaining normal intervals in the selected window: mean RR, SDNN (sample
standard deviation), RMSSD, pNN50, SD1 and SD2. Successive differences are only formed between
intervals that were neighbours in the original series, so removing an artifact never creates a jump.
Values appear once there are at least ten usable intervals. Short windows are noisy: one minute is
enough for RMSSD, SDNN needs longer to mean much.

**ECG** samples are microvolts at 130 Hz. The display runs through a 0.5 Hz high-pass (baseline
wander) and a 50 Hz notch (mains hum); switch **Filter** off to see the raw signal. Exports always
contain the raw samples. When the stream starts, the H10's amplifier needs two to three seconds to
settle (the first samples sit at about 20 mV); the filtered trace begins once that is over. The strap timestamps every packet, so lost packets are detected and shown as
a gap of the right length instead of silently shortening the recording.

## What changed from version 1

Version 1 was a Python desktop program (PyQt5 + Matplotlib). This is a rewrite as a web app, and it
fixes several things that were wrong:

- HRV was computed over every interval since program start, without removing artifacts. One missed
  beat was enough to push RMSSD to implausible values for the rest of the session.
- "Average heart rate" was the average of the last 100 samples, not of the session.
- The heart rate packet parser ignored the energy-expended field and read it as an RR interval when present.
- Chart axes were sample counts, not time. The ECG redrew in half-second jumps and rescaled constantly.
- A lost connection went unnoticed; there was no reconnect and no check of the sensor's answer when starting the ECG.

## Files

```
index.html, css/app.css   page and styling
js/protocol.js            Bluetooth packet formats (heart rate measurement, Polar PMD)
js/hrv.js                 artifact detection and HRV
js/dsp.js                 display filters
js/session.js             recording of one session
js/sources.js             Web Bluetooth connection and the demo simulator
js/charts.js              canvas charts
js/export.js              CSV and print report
js/main.js                wiring of the page
tests/                    unit tests, including a simulated strap for the connection logic
```

## Limits

- The Bluetooth part has automated tests against a simulated strap. With a real H10 (firmware 5.0.0) the
  packet formats and the session logic were checked against recorded data, and the app has been used
  in Bluefy on an iPhone.
- Phones stop web pages when the screen locks. The app keeps the screen on while connected; if the
  browser is sent to the background the recording pauses and reconnects afterwards.
- The recording lives in memory only. Reloading the page discards it – export first.
- The mains filter is set to 50 Hz (`MAINS_HZ` in `js/session.js`).

## Credits

Protocol details from the Bluetooth Heart Rate Service specification and the
[Polar BLE SDK](https://github.com/polarofficial/polar-ble-sdk) documentation.
Not affiliated with Polar Electro.
