// S18a: the API accepts only binary little-endian Gaussian PLYs whose length matches the header
// (lib/validation.ts parsePlyHeader), so every test result is built here.
export const splatProperties = ['x', 'y', 'z', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3', 'f_dc_0', 'f_dc_1', 'f_dc_2'];

/** A PLY header; each argument can be swapped out to build an invalid one. */
export const plyHeader = ({ format = 'format binary_little_endian 1.0', count = 1, properties = splatProperties.map(p => `property float ${p}`) } = {}) =>
  Buffer.from(`ply\n${format}\nelement vertex ${count}\n${properties.map(p => `${p}\n`).join('')}end_header\n`);

/** One splat at x, as a valid binary Gaussian PLY (header plus 14 float32s). */
export function splatPly(x = 0) {
  const body = Buffer.alloc(splatProperties.length * 4);
  [x, 0, 0, 1, -2, -2, -2, 1, 0, 0, 0, 0, 0, 0].forEach((value, i) => body.writeFloatLE(value, i * 4));
  return Buffer.concat([plyHeader(), body]);
}
