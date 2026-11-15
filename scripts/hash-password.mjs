import {randomBytes,scryptSync} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
// Pipe the password through stdin so it is not placed in shell history or process arguments.
let password=''; for await(const chunk of process.stdin) password+=chunk;
password=password.trimEnd(); if(password.length<12) throw new Error('Use an admin password with at least 12 characters.');
const salt=randomBytes(16).toString('hex');console.log(`${salt}:${scryptSync(password,salt,64).toString('hex')}`);
