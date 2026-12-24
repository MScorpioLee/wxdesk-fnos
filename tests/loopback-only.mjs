// Only loaded in the spawned test process. Prevent the test from advertising
// an HTTP server on any of the computer's real network interfaces.
import os from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
os.networkInterfaces=()=>({lo:[{address:'127.0.0.1',family:'IPv4',internal:true}]});
syncBuiltinESMExports();
