/** The demo bundles the real router for the browser; these Node imports are never called there. */
const unavailable = () => { throw new Error('not available in the demo'); };
export const readFileSync = unavailable;
export const statSync = unavailable;
export const existsSync = () => false;
export const createHash = unavailable;
export const setTimeout = unavailable;
export default {};
