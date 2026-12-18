/* OVERDRIVE HORIZON — selectable cars.
 *
 * Adapted from Dustline Racing's src/game/cars.js (Rally Hatch 4x4, Stratos
 * Sprint RWD). Dustline's numbers drive a different physics model, so they are
 * mapped onto Redrock's tunable terms rather than copied:
 *   power       multiplier on engine torque
 *   drag        multiplier on aerodynamic drag
 *   steer       multiplier on steering lock
 *   powerShare  fraction of drive traction taken by the FRONT axle (Redrock's
 *               stock car is rear-biased at 0.15)
 * `shape` is cosmetic: 'wedge' lowers the body and roof for the Stratos.
 */
export const CARS = [
  { id: 'hatch', name: 'Rally Hatch', drive: '4x4',
    hint: 'More traction, stable exits',
    tune: { power: 1.0, drag: 1.0, steer: 1.0, powerShare: 0.42 }, shape: 'rally' },
  { id: 'stratos', name: 'Stratos Sprint', drive: 'RWD',
    hint: 'More power, throttle drifts, needs counter-steer',
    tune: { power: 1.16, drag: 0.9, steer: 1.05, powerShare: 0.04 }, shape: 'wedge' },
  { id: 'classic', name: 'Redrock Classic', drive: 'RWD-biased',
    hint: 'The original rally car',
    tune: { power: 1, drag: 1, steer: 1, powerShare: 0.15 }, shape: 'rally' },
];
export const carById = id => CARS.find(c => c.id === id) || CARS[2];
