// Copyright (c) 2026, NVIDIA CORPORATION.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const path = require('node:path');
const {test} = require('node:test');
const {pomVersion} = require('../index');

const maven = 'http://maven.apache.org/POM/4.0.0';
const version = '<version>26.12.0-SNAPSHOT</version>';
const project = body => '<project>' + body + '</project>';

test('only the direct project version counts', () => {
  const decoys = [
    '<parent><version>26.09</version></parent>',
    '<dependencies><dependency><version>26.10</version></dependency></dependencies>',
    '<!-- <version>26.11</version> -->',
    '<![CDATA[</project><version>26.01</version>]]>',
    '<description>Build &amp; test</description>',
  ].join('\n');
  assert.equal(pomVersion(project(decoys)), null);
  assert.equal(pomVersion(project(decoys + version)), '26.12');
  assert.equal(pomVersion(project('<version>\n 27.01.2.3-rc.4 \r\n</version>')), '27.01');
});

test('recognizes Maven namespaces, XML declarations and quoted attributes', () => {
  const header = '\ufeff<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<!-- POM -->\n';
  const root = '<project xmlns="' + maven + '"\n xsi:schemaLocation="a > b" xmlns:xsi="urn:xsi">';
  assert.equal(pomVersion(header + root + version + '</project>'), '26.12');
  const prefixed = '<m:project xmlns:m="' + maven + '">';
  assert.equal(pomVersion(prefixed + '<m:version label=\'a\'>26.08</m:version></m:project>'), '26.08');
  assert.equal(pomVersion(prefixed + version + '</m:project>'), null);
  assert.equal(pomVersion(root + '<version xmlns="">26.08</version></project>'), null);
  assert.equal(pomVersion('<project xmlns="urn:other">' + version + '</project>'), null);
});

test('omits missing, ambiguous, nested and invalid versions', () => {
  for (const body of [
    '', version + version, '<version/>' + version, '<version>26.12<child/></version>',
    '<version>26.00</version>', '<version>26.13</version>', '<version>26.12-</version>',
    '<version>26.12x</version>', '<version>26.12.0-SNAPSHOT extra</version>',
  ]) assert.equal(pomVersion(project(body)), null, body);
});

test('rejects malformed XML even after reading a plausible version', () => {
  const valid = project(version);
  for (const text of [
    '<broken', '<project>' + version, '<pom>' + version + '</pom>', valid + valid, valid + 'tail',
    '<!DOCTYPE project>' + valid, '<?xml?>' + valid, '<!-- bad -- comment -->' + valid,
    '<project a="1" a="2">' + version + '</project>', '<project a=bad>' + version + '</project>',
    ...['<a></b>', '<a>', '<b/>]]>', '<a x="bad>', '<p:unknown/>', '\x00', '&bad;',
      '<!--', '<![CDATA[', '</project><project>', '<a>'.repeat(10000)].map(tail => project(version + tail)),
  ]) assert.equal(pomVersion(text), null, text.slice(0, 100));
});

test('isolate Python and omit the suggestion if it is unavailable or times out', t => {
  const input = project(version);
  for (const code of ['ENOENT', 'ETIMEDOUT']) {
    const exec = t.mock.method(childProcess, 'execFileSync', () => {
      throw Object.assign(new Error(code), {code});
    });
    assert.equal(pomVersion(input), null);
    const [command, args, options] = exec.mock.calls[0].arguments;
    assert.equal(command, 'python3');
    assert.deepEqual(args, ['-I', path.join(__dirname, '..', 'pom_version.py')]);
    assert.equal(options.input, input);
    assert.deepEqual(options.env, process.env.PATH ? {PATH: process.env.PATH} : {});
    assert.equal(options.timeout, 5000);
    assert.equal(options.maxBuffer, 1024);
    exec.mock.restore();
  }
});
