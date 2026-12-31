import Script from 'next/script';

/**
 * AIVH standard GA4 tag — byte-identical in every AIVH repo. Do not fork per site.
 *
 * - NEXT_PUBLIC_GA_MEASUREMENT_ID: this venture's own GA4 property (primary).
 * - NEXT_PUBLIC_GA_PORTFOLIO_ID:   optional AIVH Portfolio roll-up stream.
 *
 * Google Consent Mode v2: the tag always loads. Consent defaults to granted,
 * except in the EEA/UK/CH where it defaults to denied until the visitor accepts.
 * A site cookie banner updates consent through either
 *   - window.gtag('consent','update',{...}), or
 *   - the `cookie-consent-change` event / `cookie-consent` cookie ('accepted' | 'declined').
 *
 * Renders nothing when no valid ID is configured.
 */
const VALID = /^G-[A-Z0-9]{6,12}$/;

const DENIED_REGIONS = [
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV',
  'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'GB', 'CH',
];

export function GoogleAnalytics() {
  const ids = [process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID, process.env.NEXT_PUBLIC_GA_PORTFOLIO_ID]
    .map((v) => (v ?? '').trim())
    .filter((v, i, all) => VALID.test(v) && all.indexOf(v) === i);

  if (ids.length === 0) return null;

  const granted = "{ad_storage:'granted',ad_user_data:'granted',ad_personalization:'granted',analytics_storage:'granted'}";
  const denied = "{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied'}";

  const init = `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}window.gtag=gtag;
gtag('consent','default',${granted});
gtag('consent','default',Object.assign(${denied},{region:${JSON.stringify(DENIED_REGIONS)},wait_for_update:500}));
(function(){function apply(v){if(v==='accepted')gtag('consent','update',${granted});else if(v==='declined')gtag('consent','update',${denied});}
try{var m=document.cookie.match(/(?:^|; )cookie-consent=([^;]*)/);if(m)apply(decodeURIComponent(m[1]));}catch(e){}
window.addEventListener('cookie-consent-change',function(e){apply(e&&e.detail);});})();
gtag('js',new Date());
${ids.map((id) => `gtag('config','${id}');`).join('\n')}`;

  return (
    <>
      <Script id="aivh-ga4-init" strategy="afterInteractive">
        {init}
      </Script>
      <Script
        id="aivh-ga4-lib"
        src={`https://www.googletagmanager.com/gtag/js?id=${ids[0]}`}
        strategy="afterInteractive"
      />
    </>
  );
}

export default GoogleAnalytics;
