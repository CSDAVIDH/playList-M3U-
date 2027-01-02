/** @type {import('next').NextConfig} */
module.exports = {
  experimental: {
    // The definitive lists are read at runtime and must ship with the catalog route.
    outputFileTracingIncludes: {
      '/api/catalog': ['TV', 'TV_24_7', 'RADIO'].map(name => `./data/delivery/final/${name}.json`),
      '/api/stream': ['TV', 'TV_24_7', 'RADIO'].map(name => `./data/delivery/final/${name}.json`),
    },
  },
};
