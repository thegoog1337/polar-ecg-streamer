// Bluetooth LE wire formats used by Polar chest straps.
// Pure functions only: nothing here touches Bluetooth, so everything is unit tested
// with plain byte arrays (see tests/).
//
// References:
//   * Bluetooth SIG, Heart Rate Service 1.0 (Heart Rate Measurement, 0x2A37)
//   * Polar BLE SDK, "Polar Measurement Data" (PMD) specification

export const HR_SERVICE = 'heart_rate';
export const HR_MEASUREMENT = 'heart_rate_measurement';
export const BATTERY_SERVICE = 'battery_service';
export const BATTERY_LEVEL = 'battery_level';
export const DEVICE_INFO_SERVICE = 'device_information';
export const MODEL_NUMBER = 'model_number_string';
export const FIRMWARE_REVISION = 'firmware_revision_string';

export const PMD_SERVICE = 'fb005c80-02e7-f387-1cad-8acd2d8df0c8';
export const PMD_CONTROL = 'fb005c81-02e7-f387-1cad-8acd2d8df0c8';
export const PMD_DATA = 'fb005c82-02e7-f387-1cad-8acd2d8df0c8';

export const PMD_TYPE_ECG = 0x00;
export const PMD_OP_START = 0x02;
export const PMD_OP_STOP = 0x03;
export const PMD_STATUS_OK = 0x00;
export const PMD_STATUS_ALREADY_IN_STATE = 0x06;

const PMD_FEATURES_RESPONSE = 0x0f;
const PMD_CONTROL_RESPONSE = 0xf0;
const PMD_HEADER_LEN = 10; // type (1) + timestamp (8) + frame type (1)

const PMD_STATUS_TEXT = [
  'success', 'invalid op code', 'invalid measurement type', 'not supported', 'invalid length',
  'invalid parameter', 'already in state', 'invalid resolution', 'invalid sample rate',
  'invalid range', 'invalid MTU', 'invalid number of channels', 'invalid state', 'device in charger',
];

export const ECG_SAMPLE_RATE_HZ = 130;
export const ECG_RESOLUTION_BITS = 14;

/** Accepts DataView, typed array, ArrayBuffer or a plain array of bytes. */
function asView(data) {
  if (data instanceof DataView) return data;
  if (ArrayBuffer.isView(data)) return new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new DataView(data);
  return new DataView(Uint8Array.from(data).buffer);
}

/**
 * Heart Rate Measurement (0x2A37).
 * Layout: flags | HR uint8 or uint16 | [energy expended uint16] | [RR uint16 ...]
 * RR intervals are transmitted in units of 1/1024 s and returned in milliseconds.
 * `contact` is null when the sensor does not report skin contact at all.
 */
export function parseHeartRateMeasurement(data) {
  const dv = asView(data);
  if (dv.byteLength < 2) throw new RangeError('heart rate measurement too short');

  const flags = dv.getUint8(0);
  const hr16 = (flags & 0x01) !== 0;
  const contactDetected = (flags & 0x02) !== 0;
  const contactSupported = (flags & 0x04) !== 0;
  const energyPresent = (flags & 0x08) !== 0;
  const rrPresent = (flags & 0x10) !== 0;

  let offset = 1;
  let bpm;
  if (hr16) {
    if (dv.byteLength < 3) throw new RangeError('heart rate measurement truncated');
    bpm = dv.getUint16(offset, true);
    offset += 2;
  } else {
    bpm = dv.getUint8(offset);
    offset += 1;
  }

  let energyKj = null;
  if (energyPresent) {
    if (dv.byteLength < offset + 2) throw new RangeError('heart rate measurement truncated');
    energyKj = dv.getUint16(offset, true);
    offset += 2;
  }

  const rr = [];
  if (rrPresent) {
    for (; offset + 2 <= dv.byteLength; offset += 2) {
      rr.push((dv.getUint16(offset, true) * 1000) / 1024);
    }
  }

  return { bpm, rr, contact: contactSupported ? contactDetected : null, energyKj };
}

/** op | type | setting 0 (sample rate) x1 uint16 | setting 1 (resolution) x1 uint16 */
export function buildEcgStart(sampleRate = ECG_SAMPLE_RATE_HZ, resolution = ECG_RESOLUTION_BITS) {
  return Uint8Array.of(
    PMD_OP_START, PMD_TYPE_ECG,
    0x00, 0x01, sampleRate & 0xff, sampleRate >> 8,
    0x01, 0x01, resolution & 0xff, resolution >> 8,
  );
}

export function buildEcgStop() {
  return Uint8Array.of(PMD_OP_STOP, PMD_TYPE_ECG);
}

/** Value read from the PMD control point: the set of supported measurement type ids. */
export function parsePmdFeatures(data) {
  const dv = asView(data);
  const types = new Set();
  if (dv.byteLength < 2 || dv.getUint8(0) !== PMD_FEATURES_RESPONSE) return types;
  const bits = dv.getUint8(1);
  for (let bit = 0; bit < 8; bit++) if (bits & (1 << bit)) types.add(bit);
  return types;
}

/** Indication from the PMD control point, or null if it is not a command response. */
export function parsePmdControlResponse(data) {
  const dv = asView(data);
  if (dv.byteLength < 4 || dv.getUint8(0) !== PMD_CONTROL_RESPONSE) return null;
  const status = dv.getUint8(3);
  return {
    opcode: dv.getUint8(1),
    measurementType: dv.getUint8(2),
    status,
    ok: status === PMD_STATUS_OK,
    statusText: PMD_STATUS_TEXT[status] ?? `error ${status}`,
  };
}

/**
 * PMD data notification carrying ECG samples.
 * Layout: type | timestamp uint64 ns | frame type | samples int24 LE ...
 * `timestampNs` (BigInt) is the sensor clock at the LAST sample of the frame, 0n if absent.
 * Samples are microvolts. Returns null for other measurement types / encodings.
 */
export function parseEcgFrame(data) {
  const dv = asView(data);
  if (dv.byteLength < PMD_HEADER_LEN || dv.getUint8(0) !== PMD_TYPE_ECG) return null;
  if (dv.getUint8(9) !== 0x00) return null; // only the raw 3-byte frame type exists for ECG

  const timestampNs = dv.getBigUint64(1, true);
  const count = Math.floor((dv.byteLength - PMD_HEADER_LEN) / 3);
  const samples = new Int32Array(count);
  for (let i = 0, o = PMD_HEADER_LEN; i < count; i++, o += 3) {
    const v = dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getUint8(o + 2) << 16);
    samples[i] = (v << 8) >> 8; // sign-extend 24 -> 32 bit
  }
  return { timestampNs, samples };
}
