import type { GPU } from '../../../shared/types'

export function DriveLogo() {
  return (
    <svg viewBox="0 0 30 27" width="21" height="21" aria-hidden="true">
      <path fill="#0066da" d="M0 18L5 26L10 18Z" />
      <path fill="#00ac47" d="M0 18L10 1H20L10 18Z" />
      <path fill="#ea4335" d="M10 1H20L15 9.5Z" />
      <path fill="#ffba00" d="M20 1L30 18L25 26L15 9.5Z" />
      <path fill="#2684fc" d="M5 26H25L30 18H10Z" />
      <path fill="#00832d" d="M20 18H30L25 26Z" />
    </svg>
  )
}
export function GoogleLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24">
      <path
        fill="#4285f4"
        d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.4c-.3 1.5-1.1 2.7-2.4 3.5v3h3.9c2.3-2.1 3.6-5.1 3.6-8.7Z"
      />
      <path
        fill="#34a853"
        d="M12 24c3.2 0 5.9-1.1 7.9-3L16 18a7 7 0 0 1-10.7-3.8h-4v3.1A12 12 0 0 0 12 24Z"
      />
      <path fill="#fbbc05" d="M5.3 14.2a7 7 0 0 1 0-4.4V6.7h-4a12 12 0 0 0 0 10.6Z" />
      <path
        fill="#ea4335"
        d="M12 4.7c1.8 0 3.4.6 4.7 1.9L20.2 3A12 12 0 0 0 1.3 6.7l4 3.1A7 7 0 0 1 12 4.7Z"
      />
    </svg>
  )
}

export function ChipArt() {
  const top =
    'M 0 -37 L 67 -2 Q 71 0 67 2 L 4 36 Q 0 38 -4 36 L -67 2 Q -71 0 -67 -2 L -4 -36 Q 0 -38 0 -37'
  return (
    <svg className="art" viewBox="0 0 330 150" aria-hidden="true">
      <defs>
        <linearGradient id="surface" x2=".95" y2="1">
          <stop stopColor="#fff" />
          <stop offset=".48" stopColor="#f5f3ff" />
          <stop offset="1" stopColor="#b9b4ff" />
        </linearGradient>
        <linearGradient id="edge">
          <stop stopColor="#b5b1ff" />
          <stop offset=".48" stopColor="#928bef" />
          <stop offset=".52" stopColor="#7970ea" />
          <stop offset="1" stopColor="#665ad6" />
        </linearGradient>
        <linearGradient id="core" x2="1" y2=".45">
          <stop stopColor="#a49bff" />
          <stop offset=".7" stopColor="#7368ed" />
          <stop offset="1" stopColor="#665bee" />
        </linearGradient>
        <pattern id="traces" width="64" height="34" patternUnits="userSpaceOnUse">
          <path d="M0 0L64 34M64 0L0 34" stroke="#a49be6" strokeWidth=".6" opacity=".23" />
          <circle cx="32" cy="17" r="1.15" fill="#a59bf0" opacity=".45" />
        </pattern>
        <filter id="soft" x="-100%" width="300%" height="400%" y="-100%">
          <feGaussianBlur stdDeviation="9" />
        </filter>
      </defs>
      <rect width="330" height="150" fill="url(#traces)" />
      <g transform="translate(198 88)">
        <g fill="none" stroke="#afa8f5" strokeWidth="1">
          {[-1, 1].map((n) => (
            <g key={n} transform={`scale(${n} 1)`}>
              <path d="M-47 5l-39 -21h-40l-50 -27M-50 -10l-50 -27h-36M-40 18l-64 34h-60M-60 10l-36 19h-30l-62 33M-58 -10l-24 -13h-34" />
              {[
                [126, -16],
                [136, -37],
                [96, 29],
                [116, -23],
                [164, 52]
              ].map(([x, y]) => (
                <circle key={x} cx={-x} cy={y} r="2.6" fill="white" />
              ))}
            </g>
          ))}
        </g>
        <path
          d={top}
          transform="translate(1 11) scale(1.12)"
          fill="#6550ee"
          opacity=".35"
          filter="url(#soft)"
        />
        {[0, -13, -26].map((y, i) => (
          <g transform={`translate(0 ${y})`} key={y}>
            <path
              d="M-69 0v7q0 2 4 4l61 33q4 2 8 0l61-33q4-2 4-4V0Z"
              fill="url(#edge)"
              stroke="#857dee"
              strokeWidth=".8"
            />
            <path d={top} fill="url(#surface)" stroke="#9188f5" strokeWidth="1" />
            <path d={top} fill="none" stroke="white" opacity=".8" transform="scale(.94)" />
            {i !== 2 &&
              [0, 1, 2].map((k) => (
                <circle key={k} cx={47 + k * 6} cy={17 - k * 3.2} r="1.45" fill="white" />
              ))}
          </g>
        ))}
        <g transform="translate(0 -30)">
          {[-1, 1].map((n) => (
            <g key={n} transform={`scale(1 ${n})`}>
              {Array.from({ length: 8 }, (_, k) => (
                <path
                  key={k}
                  stroke="#8477e7"
                  strokeWidth="1.8"
                  d={`M${-40 + k * 5.2} ${2 + k * 2.8}l-6 3M${40 - k * 5.2} ${2 + k * 2.8}l6 3`}
                />
              ))}
            </g>
          ))}
          <path d={top} transform="translate(0 4) scale(.59)" fill="#4f43cd" />
          <path d={top} transform="scale(.59)" fill="url(#core)" stroke="#7367ef" />
          <g fill="none" stroke="#fff" strokeWidth="3.6" transform="scale(1 .58) rotate(-28)">
            <rect x="-18" y="-10" width="24" height="20" rx="10" />
            <rect x="-6" y="-10" width="24" height="20" rx="10" />
          </g>
        </g>
      </g>
    </svg>
  )
}

export function Device({ gpu }: { gpu: GPU }) {
  if (gpu === 'CPU')
    return (
      <svg className="device" width="48" height="33" viewBox="0 0 48 33" aria-hidden="true">
        <g
          transform="translate(4 1)"
          stroke="currentColor"
          fill="var(--device)"
          strokeWidth="1.4"
          strokeLinecap="round"
        >
          {[6, 11, 16, 21, 26].map((x) => (
            <path key={x} d={`M${x} 0v32M0 ${x}h32`} />
          ))}
          <rect width="26" height="26" x="3" y="3" rx="4" />
          <rect width="17" height="17" x="7.5" y="7.5" rx="2" />
          <path d="M11 13v-2h3" opacity=".6" />
        </g>
      </svg>
    )
  const n = gpu === 'T4' ? 1 : gpu === 'G4' ? 3 : 2
  return (
    <svg width="52" height="34" viewBox="0 0 54 34" className="device" aria-hidden="true">
      <g
        strokeWidth="1.4"
        stroke="currentColor"
        fill="var(--device)"
        strokeLinejoin="round"
        strokeLinecap="round"
      >
        <path d="M4 5H1m3 0v26M9 26v3h26v-3m-18 0v3" />
        <rect x="4" y="7" width="47" height="19" rx="2.5" />
        {Array.from({ length: n }, (_, i) => (
          <g key={i} transform={`translate(${n === 3 ? 13 + i * 14 : 15 + i * 18} 16.5)`}>
            <circle r={n === 3 ? 5.8 : 7} fill="var(--card)" />
            <circle r="1.45" fill="currentColor" />
            {Array.from({ length: 5 }, (_, j) => (
              <path
                key={j}
                transform={`rotate(${72 * j})`}
                d="M0 -1.5Q-2 -3 -1 -4.5"
                fill="none"
                strokeWidth="1.1"
              />
            ))}
          </g>
        ))}
        {n < 3 &&
          [0, 1, 2].map((k) => (
            <path key={k} d={`M${n === 1 ? 28 : 43} ${13 + k * 3.4}h${n === 1 ? 17 : 4}`} />
          ))}
      </g>
    </svg>
  )
}
