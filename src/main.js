// Original static shell entry point. No AI dependencies at T0.
const buildIdElement = document.querySelector('#build-id');
fetch('/version.json', { cache: 'no-store' })
  .then((response) => (response.ok ? response.json() : null))
  .then((version) => {
    buildIdElement.textContent = version?.buildId
      ? `build ${version.buildId}`
      : 'build id unavailable';
  })
  .catch(() => {
    buildIdElement.textContent = 'build id unavailable';
  });
