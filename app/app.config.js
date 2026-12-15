export default defineAppConfig({
	site: {
		name: 'DNS Manager',
		description: 'A focused control centre for Cloudflare DNS records.'
	},
	ui: {
		colors: {
			primary: 'orange',
			neutral: 'comet'
		},
		button: {
			slots: {
				base: 'rounded-lg font-medium'
			},
			defaultVariants: {
				size: 'md'
			}
		},
		input: {
			slots: {
				base: 'rounded-lg'
			}
		},
		textarea: {
			slots: {
				base: 'rounded-lg'
			}
		},
		select: {
			slots: {
				base: 'rounded-lg'
			}
		},
		selectMenu: {
			slots: {
				base: 'rounded-lg'
			}
		},
		card: {
			slots: {
				root: 'rounded-xl'
			}
		},
		dashboardNavbar: {
			slots: {
				title: 'tracking-tight',
				toggle: 'min-h-10 min-w-10 -ms-2 justify-center'
			}
		},
		navigationMenu: {
			slots: {
				link: 'gap-2.5 rounded-lg max-lg:min-h-11 aria-[current=page]:before:bg-primary/10',
				linkLeadingIcon: 'size-4.5'
			}
		},
		table: {
			slots: {
				thead: 'bg-muted',
				th: 'text-toned font-medium whitespace-nowrap',
				separator: 'bg-(--ui-border)'
			}
		},
		toast: {
			slots: {
				root: 'rounded-xl bg-elevated gap-3 p-3.5',
				title: 'wrap-anywhere',
				description: 'wrap-anywhere',
				close: '-m-1.5 p-1.5'
			}
		},
		formField: {
			slots: { help: 'wrap-anywhere', error: 'wrap-anywhere' }
		},
		modal: {
			slots: {
				content: 'rounded-xl overscroll-contain'
			}
		},
		dropdownMenu: {
			slots: {
				content: 'rounded-lg'
			},
			defaultVariants: {
				size: 'sm'
			}
		}
	}
})
