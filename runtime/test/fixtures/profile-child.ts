// A test child that reports the profile folder its own children would get, then waits until it is killed.
import { testChildEnvironment } from '../support/contained-environment.ts';

console.log(testChildEnvironment()['LOCALAPPDATA']);
setInterval(() => {}, 1000);
