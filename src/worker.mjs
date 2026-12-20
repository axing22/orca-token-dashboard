import {scan} from './usage.mjs'

export default function activate(orca) {
  let pending
  orca.panels.handle('usage.read', () => {
    pending ??= scan().finally(() => { pending = undefined })
    return pending
  })
}
