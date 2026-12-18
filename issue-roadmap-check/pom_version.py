#!/usr/bin/env python3

# Copyright (c) 2026, NVIDIA CORPORATION.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import re
import sys
from xml.etree import ElementTree

root = ElementTree.fromstring(sys.stdin.buffer.read().decode("utf-8"))
maven = "{http://maven.apache.org/POM/4.0.0}"
if root.tag not in ("project", maven + "project"):
    sys.exit()
versions = root.findall("version" if root.tag == "project" else maven + "version")
if len(versions) == 1 and len(versions[0]) == 0:
    version = (versions[0].text or "").strip()
    match = re.fullmatch(r"(\d{2}\.(?:0[1-9]|1[0-2]))(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?", version, re.ASCII)
    if match:
        print(match[1])
