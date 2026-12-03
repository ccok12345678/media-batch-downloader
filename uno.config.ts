import { defineConfig, presetIcons, presetUno } from 'unocss';

export default defineConfig({
  presets: [
    presetUno(),
    presetIcons({
      scale: 1.1,
      extraProperties: {
        display: 'inline-block',
        'vertical-align': 'middle',
      },
    }),
  ],
  theme: {
    colors: {
      canvas: '#0E1014',
      surface: {
        1: '#151921',
        2: '#1C222D',
        3: '#252C3A',
      },
      line: {
        subtle: '#232A36',
        strong: '#343E50',
      },
      ink: {
        primary: '#F3F5F8',
        secondary: '#9BA4B5',
        muted: '#697386',
      },
      accent: {
        DEFAULT: '#FF5A26',
        hover: '#FF7043',
        soft: 'rgba(255, 90, 38, 0.14)',
      },
      ok: '#10B981',
      info: '#38BDF8',
      warn: '#F59E0B',
      danger: '#F43F5E',
    },
    fontFamily: {
      sans: "'SF Pro Display', 'Avenir Next', 'PingFang TC', 'Noto Sans TC', system-ui, sans-serif",
      mono: "'JetBrains Mono', 'SF Mono', ui-monospace, Menlo, monospace",
    },
  },
  shortcuts: {
    'btn-base':
      'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
    'btn-primary':
      'btn-base bg-accent text-white hover:bg-accent-hover px-3 py-1.5 text-xs',
    'btn-secondary':
      'btn-base bg-surface-2 text-ink-primary border border-line-strong hover:bg-surface-3 px-2.5 py-1.5 text-xs',
    'btn-ghost':
      'btn-base bg-transparent text-ink-secondary hover:text-ink-primary hover:bg-surface-2 px-2 py-1 text-xs',
    'input-field':
      'w-full rounded-md bg-canvas border border-line-strong px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus:border-accent focus:outline-none transition-colors',
    'panel-card': 'rounded-lg bg-surface-1 border border-line-subtle',
  },
});
