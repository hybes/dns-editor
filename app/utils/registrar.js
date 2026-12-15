// Only offer checkout when the registration and renewal prices can both be shown.
const amount = /^\d{1,12}(?:\.\d{1,8})?$/

export const registrationQuote = (result) => {
	const pricing = result?.pricing
	if (result?.registrable !== true || result.tier !== 'standard') return null
	if (!/^[A-Z]{3}$/.test(pricing?.currency || '')) return null
	return amount.test(String(pricing.registration_cost ?? '')) && amount.test(String(pricing.renewal_cost ?? ''))
		? pricing
		: null
}
