import {hook} from './scope.mjs'
import fs from 'node:fs'
process.stdout.write(JSON.stringify(hook(JSON.parse(fs.readFileSync(0,'utf8')))))
