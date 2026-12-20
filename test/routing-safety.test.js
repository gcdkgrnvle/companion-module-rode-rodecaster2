import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DeskApiResources } from '../src/desk-api-resources.js'
import { formatMixLevel } from '../src/model.js'
import { decodeChangeFrame, encodeFullSync, encodePropertyChanged } from '../src/protocol/change-frame.js'
import { V } from '../src/protocol/juce-var.js'
import { Layout } from '../src/protocol/layout.js'
import { releaseValue } from '../src/protocol/trigger.js'
import { encodeReports, Reassembler, REPORT_ID_IN } from '../src/protocol/usb.js'
import { setCellLevel, setCellState } from '../src/routing.js'
import { n, nc, np, repeat } from './protocol/helpers.js'

const stubs = {
	'node-hid': `
		const forbidden = () => { throw new Error('real HID access forbidden in routing safety tests') }
		export default { setDriverType() {}, devices: forbidden, HIDAsync: { open: forbidden } }
	`,
	'@companion-module/base': `
		export class InstanceBase {}
		export const InstanceStatus = { Ok: 'ok', Connecting: 'connecting', Disconnected: 'disconnected' }
		export const combineRgb = (r, g, b) => (r << 16) | (g << 8) | b
	`,
}
const hooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.hasOwn(stubs, specifier)) {
			return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
		}
		return nextResolve(specifier, context)
	},
})
const { RodecasterInstance } = await import('../src/main.js')
hooks.deregister()

const identity = { serialNumber: 'synthetic-routing-safety-serial', productId: 1 }

class FakeHid extends EventEmitter {
	constructor(sourceCount = 4) {
		super()
		this.tree = nc('DEVICE', [
			nc('PHYSICALINTERFACE', [...repeat(3, 'FADER')]),
			...repeat(3, 'CHANNEL'),
			...repeat(sourceCount * 13, 'MIX'),
			...repeat(sourceCount, 'INPUTSOURCE'),
			...repeat(10, 'MIXMINUSES'),
			np('OUTPUT', {
				outputMonLevel: V.double(0.5),
				outputMonMute: V.bool(false),
				outputMonAutoMute: V.bool(false),
				outputMonAutoMuteActive: V.bool(false),
				outputBTLevel: V.double(0.25),
				outputBTMute: V.bool(false),
			}),
			np('SYSTEM', { disableAllHeadphoneOutputs: V.bool(false) }),
			np('GUI', { selectedBank: V.int(0), screenBrightness: V.int(255), activeButtonsBrightness: V.int(8) }),
			np('DUCKER', { duckerDepth: V.double(-7) }),
			np('RECORDER', { recordState: V.int(0), requestRecordState: V.int(0), requestDropMarker: V.double(0) }),
			...repeat(4, 'EFFECTS_PARAMETERS'),
			nc('SOUNDPADS', [n('PAD')]),
		])
		this.layout = Layout.fromFullSync(this.tree)
		for (let strip = 0; strip < 3; strip++) {
			const node = this.tree.getByPath(this.layout.channelPath(strip))
			node.properties.set('channelInputSource', V.int(strip))
			node.properties.set('channelOutputMute', V.bool(false))
			node.properties.set('channelCueEnable', V.bool(false))
		}
		for (let output = 0; output < 10; output++) {
			this.tree.getByPath(this.layout.runPath('mixMinuses', output)).properties.set('outputMixMinus', V.int(2))
		}
		for (const node of this.tree.children.filter((entry) => entry.type === 'MIX')) {
			node.properties = new Map([
				['mixMute', V.bool(false)],
				['mixDisabled', V.bool(false)],
				['mixLink', V.bool(true)],
				['mixLinkRequest', releaseValue()],
				['mixUnlinkRequest', releaseValue()],
				['mixLevelWithAnchor', V.string(formatMixLevel(0.6, 0.6))],
			])
		}
		this.reassembler = new Reassembler()
		this.writes = []
		this.beforeWrite = async () => {}
	}

	cell(source, output) {
		return this.tree.getByPath(this.layout.mixCellPath(source, output))
	}

	async write(report) {
		for (const body of this.reassembler.push(report)) {
			const change = decodeChangeFrame(body)
			assert.equal(change?.type, 'propertyChanged')
			const cell = this.layout.mixCellFromPath(change.path)
			const request = { path: change.path, cell, name: change.name, value: change.value.value }
			await this.beforeWrite(request)
			this.writes.push(request)
			const node = this.tree.getByPath(change.path)
			node.properties.set(change.name, change.value)
			if (change.name === 'mixLinkRequest') node.properties.set('mixLink', V.bool(true))
			if (change.name === 'mixUnlinkRequest') node.properties.set('mixLink', V.bool(false))
		}
	}

	async close() {}
}

async function setup(t, { sourceCount = 4 } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'rode-routing-safety-'))
	const configPath = join(dir, 'config.json')
	writeFileSync(configPath, JSON.stringify({ levelControl: true, stripNames: '' }))
	t.after(() => {
		unlinkSync(configPath)
		rmdirSync(dir)
	})
	const disk = {
		read: () => JSON.parse(readFileSync(configPath, 'utf8')),
		headphoneMutes: () => JSON.parse(JSON.parse(readFileSync(configPath, 'utf8')).headphoneMixMutes ?? '[]'),
		save: (config) => writeFileSync(configPath, JSON.stringify(config)),
	}
	const hid = new FakeHid(sourceCount)
	const instance = new RodecasterInstance({})
	const values = {}
	const checkedFeedbacks = []
	const updates = []
	instance.log = () => {}
	instance.updateStatus = () => {}
	instance.setVariableDefinitions = () => {}
	instance.setVariableValues = (next) => Object.assign(values, next)
	instance.setActionDefinitions = (definitions) => (instance.actions = definitions)
	instance.setFeedbackDefinitions = (definitions) => (instance.feedbacks = definitions)
	instance.setPresetDefinitions = () => {}
	instance.checkAllFeedbacks = () => {}
	instance.checkFeedbacks = (...ids) => checkedFeedbacks.push(...ids)
	instance.saveConfig = disk.save
	const device = instance.device
	device.start = () => {}
	device.transport.device = hid
	device.transport.info = { ...identity }
	device.on('update', (area) => updates.push(area))
	await instance.init(disk.read())
	t.after(() => {
		clearInterval(instance.clockTimer)
		device.clearTimers()
		device.transport.device = null
	})
	for (const report of encodeReports(encodeFullSync(hid.tree), REPORT_ID_IN)) device.onReport(report)
	assert.equal(device.ready, true)
	const api = new DeskApiResources(device, instance.routing)
	const change = (source, output, name, value) => {
		const path = hid.layout.mixCellPath(source, output)
		hid.cell(source, output).properties.set(name, value)
		for (const report of encodeReports(encodePropertyChanged(path, name, value), REPORT_ID_IN)) device.onReport(report)
	}
	return { instance, device, routing: instance.routing, api, hid, disk, values, checkedFeedbacks, updates, change }
}

test('borrowed sends reject cell edits and ensureCustom without writing to the desk, while unborrowed sends still work', async (t) => {
	const { device, routing, api, hid } = await setup(t)
	// Leave output 2 already unlinked so strip 0 borrows every mix except 2.
	hid.cell(0, 2).properties.set('mixLink', V.bool(false))
	device.tree.getByPath(device.layout.mixCellPath(0, 2)).properties.set('mixLink', V.bool(false))

	await device.setStripLevel(0, 0.4)
	await routing.setMode(0, 0)
	hid.writes.length = 0

	await assert.rejects(setCellState(device, 0, 1, 'link'), { statusCode: 409 })
	await assert.rejects(setCellState(device, 0, 1, 'off'), { statusCode: 409 })
	await assert.rejects(setCellLevel(device, 0, 1, 0.8), { statusCode: 409 })
	await assert.rejects(routing.setCell(0, 1, { state: 'unlink' }), { statusCode: 409 })
	await assert.rejects(api.handle('PATCH', '/routing/outputs/hp1/sources/mic1', { state: 'off', ensureCustom: true }), {
		statusCode: 409,
	})
	assert.deepEqual(hid.writes, [], 'rejected edits and ensureCustom must not mutate the desk')
	assert.equal(device.propInt(device.layout.runPath('mixMinuses', 0), 'outputMixMinus'), 0)

	// Unborrowed mix on the same source and another unborrowed source stay editable.
	await routing.setCell(0, 2, { level: 0.25 })
	await routing.setCell(1, 1, { state: 'off' })
	assert.equal(device.propBool(device.layout.mixCellPath(1, 1), 'mixDisabled'), true)
})

test('preset save and load reject while any channel is borrowed, then succeed after release', async (t) => {
	const { device, routing, api, hid } = await setup(t)
	const saved = await routing.savePreset('Baseline')
	await device.setStripLevel(0, 0.3)
	hid.writes.length = 0

	await assert.rejects(routing.savePreset('While borrowed'), { statusCode: 409 })
	await assert.rejects(routing.loadPreset(saved.id), { statusCode: 409 })
	await assert.rejects(api.handle('POST', '/routing/presets', { name: 'Via API' }), { statusCode: 409 })
	await assert.rejects(api.handle('POST', `/routing/presets/${saved.id}/load`, {}), { statusCode: 409 })
	assert.deepEqual(hid.writes, [])
	assert.equal(routing.listPresets().length, 1)

	await device.restoreFaders()
	await routing.loadPreset(saved.id)
	await routing.savePreset('After release')
	assert.equal(routing.listPresets().length, 2)
})

test('routing operations wait for an in-flight borrow or release on the shared queue before deciding', async (t) => {
	const { device, routing, hid } = await setup(t)
	const saved = await routing.savePreset('Clean')

	// Queue routing work behind an in-flight borrow: must reject once borrow completes.
	const borrowEntered = Promise.withResolvers()
	const borrowResume = Promise.withResolvers()
	t.after(() => borrowResume.resolve())
	hid.beforeWrite = async (request) => {
		if (request.name === 'mixUnlinkRequest' && request.cell?.mix === 0) {
			borrowEntered.resolve()
			await borrowResume.promise
		}
	}
	const borrowing = device.borrowStrip(0)
	await borrowEntered.promise
	const cellAfterBorrow = routing.setCell(0, 0, { state: 'off' })
	const saveAfterBorrow = routing.savePreset('Queued during borrow')
	const loadAfterBorrow = routing.loadPreset(saved.id)
	borrowResume.resolve()
	await borrowing
	await assert.rejects(cellAfterBorrow, { statusCode: 409 })
	await assert.rejects(saveAfterBorrow, { statusCode: 409 })
	await assert.rejects(loadAfterBorrow, { statusCode: 409 })

	// Queue routing work behind an in-flight release: must wait and succeed once released.
	const releaseEntered = Promise.withResolvers()
	const releaseResume = Promise.withResolvers()
	t.after(() => releaseResume.resolve())
	hid.beforeWrite = async (request) => {
		if (request.name === 'mixLinkRequest' && request.cell?.mix === 0) {
			releaseEntered.resolve()
			await releaseResume.promise
		}
	}
	const releasing = device.releaseStrip(0)
	await releaseEntered.promise
	const cellAfterRelease = routing.setCell(0, 0, { state: 'off' })
	const saveAfterRelease = routing.savePreset('Queued during release')
	releaseResume.resolve()
	await Promise.all([releasing, cellAfterRelease, saveAfterRelease])
	assert.equal(device.propBool(device.layout.mixCellPath(0, 0), 'mixDisabled'), true)
	assert.equal(routing.listPresets().length, 2)
})

test('routing link on a muted headphone bus clears that send from headphoneMutes and updates monitor feedback', async (t) => {
	const { device, routing, disk, values, updates, change } = await setup(t)
	// Save a preset with source 0 linked on HP1, then unlink source 0 and mute HP1.
	const linkedPreset = await routing.savePreset('All linked')
	await routing.setCell(0, 0, { state: 'unlink' })
	await device.setHeadphoneMixMute(1, true)
	assert.equal(device.headphoneMixMuted(1), true)
	assert.equal(values.headphone1_muted, true)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [0, 1, 2, 3] }])

	updates.length = 0
	await routing.loadPreset(linkedPreset.id)
	assert.equal(device.propBool(device.layout.mixCellPath(0, 0), 'mixMute'), false)
	assert.equal(device.headphoneMixMuted(1), false)
	assert.equal(values.headphone1_muted, false)
	assert.ok(updates.includes('monitor'), 'routing mute change on HP1 must refresh monitor feedback')
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [1, 2, 3] }])

	// If the user later hand-mutes source 0 on the desk, unmuting HP1 must leave it muted.
	change(0, 0, 'mixMute', V.bool(true))
	await device.setHeadphoneMixMute(1, false)
	assert.equal(device.propBool(device.layout.mixCellPath(0, 0), 'mixMute'), true)
	assert.equal(device.propBool(device.layout.mixCellPath(1, 0), 'mixMute'), false)
	assert.equal(device.propBool(device.layout.mixCellPath(2, 0), 'mixMute'), false)
	assert.equal(device.propBool(device.layout.mixCellPath(3, 0), 'mixMute'), false)
	assert.deepEqual(disk.headphoneMutes(), [])
})

test('routing off on a muted headphone bus drops ownership and preserves hand-muted sends when the bus stays muted', async (t) => {
	const { device, routing, disk, change } = await setup(t)
	// Source 1 is hand-muted; sources 2 and 3 are disabled; only source 0 is acquired by HP1 mute.
	change(1, 0, 'mixMute', V.bool(true))
	change(2, 0, 'mixDisabled', V.bool(true))
	change(3, 0, 'mixDisabled', V.bool(true))

	await device.setHeadphoneMixMute(1, true)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [0] }])

	await routing.setCell(0, 0, { state: 'off' })
	assert.equal(device.headphoneMixMuted(1), true)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [] }])

	// Unmuting HP1 must preserve the hand-muted source 1 and clear the empty record.
	await device.setHeadphoneMixMute(1, false)
	assert.equal(device.propBool(device.layout.mixCellPath(1, 0), 'mixMute'), true)
	assert.deepEqual(disk.headphoneMutes(), [])
})

test('routing link that unmutes the only owned send or wakes an off cell clears stale headphone-mute records', async (t) => {
	const { device, routing, disk, change } = await setup(t)
	change(1, 0, 'mixDisabled', V.bool(true))
	change(2, 0, 'mixDisabled', V.bool(true))
	change(3, 0, 'mixDisabled', V.bool(true))
	await routing.setCell(0, 0, { state: 'unlink' })
	await device.setHeadphoneMixMute(1, true)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [0] }])

	await routing.setCell(0, 0, { state: 'link' })
	assert.equal(device.headphoneMixMuted(1), false)
	assert.deepEqual(disk.headphoneMutes(), [])

	// Bus with only hand-muted sends gets an explicit mute (empty set), then routing wakes an off cell.
	change(0, 0, 'mixMute', V.bool(true))
	await device.setHeadphoneMixMute(1, true)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [] }])
	await routing.setCell(1, 0, { state: 'unlink' })
	assert.equal(device.headphoneMixMuted(1), false)
	assert.deepEqual(disk.headphoneMutes(), [])
})

test('a failed mixMute write in routing keeps headphoneMutes intact, while a later mixLinkRequest failure still updates it', async (t) => {
	const { device, hid, disk } = await setup(t)
	await device.setHeadphoneMixMute(1, true)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [0, 1, 2, 3] }])

	hid.beforeWrite = async (request) => {
		if (request.name === 'mixMute') throw new Error('synthetic mixMute failure')
	}
	await assert.rejects(setCellState(device, 0, 0, 'link'), /synthetic mixMute failure/)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [0, 1, 2, 3] }])

	hid.beforeWrite = async (request) => {
		if (request.name === 'mixLinkRequest') throw new Error('synthetic link failure')
	}
	await assert.rejects(setCellState(device, 0, 0, 'link'), /synthetic link failure/)
	assert.equal(device.propBool(device.layout.mixCellPath(0, 0), 'mixMute'), false)
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [1, 2, 3] }])
})

test('routing writes on non-headphone outputs leave headphoneMutes untouched', async (t) => {
	const { device, routing, disk } = await setup(t)
	await device.setHeadphoneMixMute(1, true)
	await routing.setCell(0, 4, { state: 'off' })
	await routing.setCell(0, 4, { state: 'link' })
	assert.deepEqual(disk.headphoneMutes(), [{ headphone: 1, sources: [0, 1, 2, 3] }])
})
