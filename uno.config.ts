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
  preflights: [
    {
      getCSS: () => `
        *, ::before, ::after {
          box-sizing: border-box;
          border-width: 0;
          border-style: solid;
          border-color: #30333B;
        }
        html {
          line-height: 1.5;
          -webkit-text-size-adjust: 100%;
          tab-size: 4;
        }
        body {
          margin: 0;
          line-height: inherit;
        }
        h1, h2, h3, h4, h5, h6 {
          font-size: inherit;
          font-weight: inherit;
          margin: 0;
        }
        p, figure, blockquote, dl, dd {
          margin: 0;
        }
        ol, ul, menu {
          list-style: none;
          margin: 0;
          padding: 0;
        }
        button, input, optgroup, select, textarea {
          font-family: inherit;
          font-feature-settings: inherit;
          font-variation-settings: inherit;
          font-size: 100%;
          font-weight: inherit;
          line-height: inherit;
          letter-spacing: inherit;
          color: inherit;
          margin: 0;
          padding: 0;
        }
        button, select {
          text-transform: none;
        }
        button,
        input:where([type='button']),
        input:where([type='reset']),
        input:where([type='submit']) {
          -webkit-appearance: button;
          appearance: button;
          background-color: transparent;
          background-image: none;
        }
        img, svg, video, canvas {
          display: block;
          max-width: 100%;
        }
        ::placeholder {
          opacity: 1;
          color: #A1A7B4;
        }
      `,
    },
  ],
  theme: {
    colors: {
      canvas: '#101114',
      surface: {
        1: '#181A1F',
        2: '#24272E',
        3: '#31353E',
      },
      line: {
        subtle: '#30333B',
        strong: '#464B56',
      },
      ink: {
        primary: '#F6F7FA',
        secondary: '#D0D3DB',
        muted: '#A1A7B4',
      },
      accent: {
        DEFAULT: '#FF9061',
        solid: '#FF804B',
        hover: '#FF996B',
        soft: 'rgba(255, 92, 40, 0.16)',
      },
      ok: '#34D399',
      info: '#38BDF8',
      warn: '#FBBF24',
      danger: '#FB7185',
    },
    fontFamily: {
      sans: "'SF Pro Text', 'SF Pro Display', 'PingFang TC', 'Noto Sans TC', system-ui, -apple-system, sans-serif",
      mono: "'JetBrains Mono', 'SF Mono', ui-monospace, Menlo, monospace",
    },
  },
  shortcuts: {
    'btn-base':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent font-medium transition-colors duration-150 cursor-pointer select-none disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
    'btn-primary':
      'btn-base bg-accent-solid border-accent/40 text-canvas enabled:hover:bg-accent-hover px-3 py-1.5 text-xs font-semibold',
    'btn-secondary':
      'btn-base bg-surface-2 text-ink-primary border-line-strong hover:bg-surface-3 hover:border-ink-muted px-2.5 py-1.5 text-xs',
    'btn-ghost':
      'btn-base bg-transparent text-ink-secondary hover:text-ink-primary hover:bg-surface-2 px-2 py-1 text-xs',
    'seg-track':
      'inline-flex items-center gap-0.5 rounded-lg bg-canvas p-0.5 border border-line-subtle',
    'seg-btn':
      'inline-flex items-center justify-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
    'seg-btn-active': 'bg-surface-3 text-ink-primary border-transparent shadow-sm',
    'seg-btn-inactive':
      'bg-transparent text-ink-secondary border-transparent hover:text-ink-primary hover:bg-surface-1',
    'chip-btn':
      'inline-flex items-center justify-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
    'chip-inactive':
      'bg-surface-2 border-transparent text-ink-secondary hover:border-ink-muted hover:text-ink-primary hover:bg-surface-2/80',
    'chip-active': 'bg-accent/12 border-accent/60 text-accent font-semibold',
    'input-field':
      'w-full rounded-md bg-canvas border border-line-strong px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted hover:border-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25 transition-colors',
    'panel-card': 'rounded-xl bg-surface-1 border border-line-subtle',
  },
});
