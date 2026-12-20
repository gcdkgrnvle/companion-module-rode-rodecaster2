/**
 * Routing (per-output custom mix) over the MIX matrix and MIXMINUSES, written
 * the same way the desk's own routing screen writes it (captured 2026-10-08,
 * Pro II fw 1.7.3):
 *   mode    MIXMINUSES[o].outputMixMinus  0 Main Mix, 1 Mix-minus, 2 Custom
 *   link    mixDisabled false, mixMute false, mixLinkRequest
 *   unlink  mixUnlinkRequest
 *   off     mixDisabled true, mixMute true   (red X)
 *   level   mixLevelWithAnchor "level|anchor" (anchor kept)
 */
import { V, pressValue } from './protocol/index.js'
import { parseMixLevel, formatMixLevel, clamp01 } from './model.js'

export const MODES = ['main', 'mixminus', 'custom']

export function routingError(message, statusCode = 400) {
	return Object.assign(new Error(message), { statusCode })
}

export function requireRoutingReady(dev) {
	if (!dev.ready) throw routingError('desk disconnected', 503)
}

export function isSendBorrowed(dev, source, output) {
	if (typeof dev.isSendBorrowed === 'function') return dev.isSendBorrowed(source, output)
	if (!dev.borrowed) return false
	for (const entry of dev.borrowed.values()) {
		if (entry.source === source && entry.mixes.includes(output)) return true
	}
	return false
}

export function hasBorrowedSends(dev) {
	return (dev.borrowed?.size ?? 0) > 0
}

export function requireSendNotBorrowed(dev, source, output) {
	if (isSendBorrowed(dev, source, output))
		throw routingError('channel is borrowed for level control; release or restore faders first', 409)
}

export function requireNoBorrowedSends(dev, action) {
	if (hasBorrowedSends(dev))
		throw routingError(`cannot ${action} while a channel is borrowed; restore faders first`, 409)
}

function validateIndex(value, count, name) {
	if (!Number.isInteger(value) || value < 0 || value >= count)
		throw routingError(`${name} must be an integer from 0 to ${count - 1}`)
}

/** @param {import('./device.js').RodecasterDevice} dev @param {number} output */
export function mixMinusPath(dev, output) {
	if (!dev.ready) return null
	return dev.layout.runPath('mixMinuses', output)
}

/** @param {import('./device.js').RodecasterDevice} dev */
export function routingState(dev) {
	if (!dev.ready) return { ready: false }
	const L = dev.layout
	const outputs = []
	for (let o = 0; o < L.mixCountPerSource; o++) {
		const mp = mixMinusPath(dev, o)
		const mode = mp ? dev.propInt(mp, 'outputMixMinus') : null
		const cells = []
		for (let s = 0; s < L.sourceCount; s++) {
			const path = L.mixCellPath(s, o)
			if (!path) continue
			const lvl = parseMixLevel(dev.propString(path, 'mixLevelWithAnchor')) ?? { level: 0, anchor: 0 }
			cells.push({
				source: s,
				level: lvl.level,
				anchor: lvl.anchor,
				link: dev.propBool(path, 'mixLink') ?? null,
				disabled: dev.propBool(path, 'mixDisabled') ?? null,
				mute: dev.propBool(path, 'mixMute') ?? null,
			})
		}
		outputs.push({ output: o, mode, modeName: MODES[mode] ?? null, cells })
	}
	const strips = []
	for (let i = 0; i < L.channelCount; i++) {
		strips.push({ strip: i, source: dev.propInt(L.channelPath(i), 'channelInputSource') ?? -1 })
	}
	return { ready: true, outputs, strips }
}

/** @param {import('./device.js').RodecasterDevice} dev */
function cellPath(dev, source, output) {
	requireRoutingReady(dev)
	validateIndex(source, dev.layout.sourceCount, 'source')
	validateIndex(output, dev.layout.mixCountPerSource, 'output')
	const p = dev.layout.mixCellPath(source, output)
	if (!p) throw routingError(`no mix cell for source ${source} output ${output}`)
	return p
}

function validateMode(dev, output, mode) {
	requireRoutingReady(dev)
	validateIndex(output, dev.layout.mixCountPerSource, 'output')
	if (![0, 1, 2].includes(mode)) throw routingError('mode must be 0, 1 or 2')
}

function validateState(state) {
	if (!['link', 'unlink', 'off'].includes(state)) throw routingError('state must be link, unlink or off')
}

function validateLevel(level) {
	if (typeof level !== 'number' || !Number.isFinite(level) || level < 0 || level > 1)
		throw routingError('level must be a number from 0 to 1')
}

/*
 * The set* functions below each queue one operation on the device's shared
 * write queue. The write* functions are their unqueued bodies for callers
 * already running inside a queued operation (routing presets): they must be
 * given that operation's guard and must never call a set* function.
 */

/** @param {import('./device.js').RodecasterDevice} dev @param {number} output @param {number} mode */
export async function setMode(dev, output, mode) {
	validateMode(dev, output, mode)
	await dev.queueOperation((guard) => writeMode(dev, output, mode, guard))
}

/** @param {import('./device.js').RodecasterDevice} dev @param {number} output @param {number} mode @param {() => void} guard */
export async function writeMode(dev, output, mode, guard) {
	guard()
	validateMode(dev, output, mode)
	const p = mixMinusPath(dev, output)
	if (!p) throw routingError(`no MIXMINUSES node for output ${output}`)
	await dev.write(p, 'outputMixMinus', V.int(mode), guard)
	guard()
	dev.emit('update', 'monitor')
}

/** @param {import('./device.js').RodecasterDevice} dev @param {number} source @param {number} output @param {'link'|'unlink'|'off'} state */
export async function setCellState(dev, source, output, state) {
	validateState(state)
	cellPath(dev, source, output)
	await dev.queueOperation((guard) => writeCellState(dev, source, output, state, guard))
}

/** @param {import('./device.js').RodecasterDevice} dev @param {number} source @param {number} output @param {'link'|'unlink'|'off'} state @param {() => void} guard */
export async function writeCellState(dev, source, output, state, guard) {
	guard()
	validateState(state)
	const p = cellPath(dev, source, output)
	requireSendNotBorrowed(dev, source, output)
	let monitorChanged = false
	try {
		if (state === 'off') {
			await dev.write(p, 'mixDisabled', V.bool(true), guard)
			monitorChanged = output < 4
			await dev.write(p, 'mixMute', V.bool(true), guard)
			guard()
			dev.reconcileHeadphoneMute?.(output, source)
		} else if (state === 'link') {
			await dev.write(p, 'mixDisabled', V.bool(false), guard)
			monitorChanged = output < 4
			await dev.write(p, 'mixMute', V.bool(false), guard)
			guard()
			dev.reconcileHeadphoneMute?.(output, source)
			await dev.write(p, 'mixLinkRequest', pressValue(), guard)
			guard()
			dev.tree.getByPath(p)?.properties.set('mixLink', V.bool(true))
		} else {
			await dev.write(p, 'mixUnlinkRequest', pressValue(), guard)
			guard()
			dev.tree.getByPath(p)?.properties.set('mixLink', V.bool(false))
		}
		guard()
		dev.emit('update', 'strips')
	} finally {
		if (monitorChanged) dev.emit('update', 'monitor')
	}
}

/** @param {import('./device.js').RodecasterDevice} dev @param {number} source @param {number} output @param {number} level 0..1 */
export async function setCellLevel(dev, source, output, level) {
	validateLevel(level)
	cellPath(dev, source, output)
	await dev.queueOperation((guard) => writeCellLevel(dev, source, output, level, guard))
}

/** @param {import('./device.js').RodecasterDevice} dev @param {number} source @param {number} output @param {number} level 0..1 @param {() => void} guard */
export async function writeCellLevel(dev, source, output, level, guard) {
	guard()
	validateLevel(level)
	const p = cellPath(dev, source, output)
	requireSendNotBorrowed(dev, source, output)
	const cur = parseMixLevel(dev.propString(p, 'mixLevelWithAnchor')) ?? { level: 0, anchor: 0 }
	await dev.write(p, 'mixLevelWithAnchor', V.string(formatMixLevel(clamp01(level), cur.anchor)), guard)
	guard()
	dev.emit('update', 'strips')
}
