#!/usr/bin/env node
'use strict';

const { main } = require('../src/knowledge/cli.js');

process.exitCode = main(process.argv.slice(2));
