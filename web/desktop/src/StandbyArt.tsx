export function StandbyArt() {
  return <svg className="standby-art" viewBox="0 0 240 128" fill="none" aria-hidden="true">
    <defs>
      <pattern id="dots" width="10" height="10" patternUnits="userSpaceOnUse">
        <circle cx="5" cy="5" r=".8" fill="#435375" />
      </pattern>
    </defs>
    <path fill="url(#dots)" d="M20 10h200v110H20z" opacity=".55" />
    <g stroke="#526993" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 32V14h18m164 0h18v18m0 64v18h-18m-164 0H20V96" />
      <path fill="#141f32" d="M78 31v-6q0-3 3-3h15q3 0 3 3v6z" />
      <path fill="#233450" d="M64 43q0-5 6-8l10-5h28l6-10q2-3 6-3h29q4 0 6 4l5 10h18q8 0 8 8v44q0 6-5 9l-11 6z" />
      <path fill="#131f34" d="M175 42l10-7q1 2 1 5v43q0 6-5 9l-11 6z" />
      <path fill="#192740" stroke="#7899ce" d="M62 45q0-8 8-8h28l7-12q2-3 6-3h28q4 0 6 4l6 11h17q8 0 8 8v46q0 8-8 8H70q-8 0-8-8z" />
      <path d="M62 51h114M62 89h114M151 37l9-6m-17-8 9-5" />
      <rect x="67" y="48" width="17" height="44" rx="4" fill="#0f1929" />
      <path d="M73 56v28m5-28v28" stroke="#304668" />
      <path d="M116 30h17" stroke="#9ebef2" strokeWidth="3" />
      <circle cx="161" cy="44" r="2.5" fill="#75a8ff" stroke="none" />
      <circle cx="126" cy="69" r="35" fill="#111b2d" />
      <path fill="#2c4366" d="M108 43a34 34 0 1 1 32 60l-10 5-31-60z" />
      {Array.from({ length: 9 }, (_, i) => <path key={i} d={`M${148 - i * 0.22} ${62 + i * 4}l10-5`} />)}
      <circle cx="117" cy="76" r="34" fill="#13213a" stroke="#7c9fd6" />
      <circle cx="117" cy="76" r="30" strokeDasharray="1 3" />
      <circle cx="117" cy="76" r="25" fill="#0a1322" stroke="#91baff" />
      <circle cx="117" cy="76" r="21" fill="#1a3361" />
      <g stroke="#709ef1" strokeWidth="1.2">
        {Array.from({ length: 6 }, (_, i) => <path key={i} transform={`rotate(${i * 60} 117 76)`} d="M97 70h24l7 12" />)}
      </g>
      <path fill="#0b1323" stroke="#86aff5" d="M111 66h12l6 10-6 10h-12l-6-10z" />
      <circle cx="113" cy="72" r="3" fill="#b7d5ff" stroke="none" />
      <path d="M43 52h8m-4-4v8m148 22h8m-4-4v8" stroke="#779bd8" />
    </g>
  </svg>;
}
