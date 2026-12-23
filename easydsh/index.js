/**
 * Host carrier for EasyDSH's browser half. Keeping this row inert and separate
 * from the main plugin lets the settings page load even when the main plugin
 * cannot activate (for example, after a broken configuration or missing binary).
 */
export const name = 'easydsh-client'
export function apply() {}
