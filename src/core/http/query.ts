/** The parameters of an address (its `search`), read in one pass: one without an `=` gets it first. */
export function readQuery(search: string): URLSearchParams {
  const query = search.startsWith('?') ? search.slice(1) : search;
  const pairs = query.split('&').map((pair) => (pair === '' || pair.includes('=') ? pair : `${pair}=`));
  return new URLSearchParams(`?${pairs.join('&')}`);
}

/** Sets or replaces one parameter of an address, preserving the rest. */
export function setParam(url: URL, name: string, value: string): void {
  const params = readQuery(url.search);
  params.set(name, value);
  url.search = params.toString();
}
