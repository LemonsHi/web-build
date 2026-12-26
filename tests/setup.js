const fetch = require('node-fetch');
const { Response } = require('node-fetch');

global.fetch = fetch;
global.Response = Response;
