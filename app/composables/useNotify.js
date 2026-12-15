// Plain-HTTP deployments have no Clipboard API, so fall back to copying from a hidden
// textarea. Throws when neither route reaches the clipboard.
const writeClipboard = async (value) => {
	// Safari needs the clipboard write to start during the click. A ClipboardItem
	// can wait for the server to supply the text without losing that user gesture.
	if (value instanceof Promise && navigator.clipboard?.write && window.ClipboardItem) {
		const content = value.then((text) => new Blob([text], { type: 'text/plain' }))
		// Observe both promises even if the browser refuses the write before the fetch finishes.
		const write = async () => navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })])
		await Promise.all([content, write()])
		return
	}
	const text = String(value instanceof Promise ? await value : value)
	if (window.isSecureContext && navigator.clipboard?.writeText) {
		await navigator.clipboard.writeText(text)
		return
	}
	const previousFocus = document.activeElement
	const area = document.createElement('textarea')
	area.value = text
	area.setAttribute('readonly', '')
	area.style.position = 'fixed'
	area.style.opacity = '0'
	document.body.appendChild(area)
	try {
		area.select()
		if (!document.execCommand('copy')) throw new Error('Clipboard access was blocked')
	} finally {
		area.remove()
		previousFocus?.focus?.()
	}
}

// Consistent toasts for the outcomes every page reports: success, warnings, failure and copying.
export function useNotify() {
	const toast = useToast()

	const success = (title, description) =>
		toast.add({ title, description, icon: 'i-lucide-circle-check', color: 'success' })

	const warning = (title, description) =>
		toast.add({ title, description, icon: 'i-lucide-triangle-alert', color: 'warning', duration: 8000 })

	const error = (title, reason, fallback) =>
		toast.add({
			title,
			description: describeError(reason, fallback),
			icon: 'i-lucide-circle-alert',
			color: 'error',
			duration: 8000
		})

	const copy = async (text, label = 'Value', { onBlocked } = {}) => {
		if (text === undefined || text === null || text === '') return
		try {
			await writeClipboard(text)
			toast.add({ title: `${label} copied`, icon: 'i-lucide-clipboard-check', color: 'neutral', duration: 2000 })
		} catch {
			// A failed fetch belongs to the caller. Only offer manual copy for a valid result.
			const value = await text
			if (onBlocked) return onBlocked(value)
			error('Couldn’t copy', 'This browser blocked clipboard access. Select the text and copy it instead.')
		}
	}

	return { success, warning, error, copy }
}
