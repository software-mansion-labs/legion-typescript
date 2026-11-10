// The part of the WebAssembly API the sandbox uses. Node's type package
// leaves the global to the DOM library, which a server package does not load.
declare namespace WebAssembly {
  class Module {
    constructor(bytes: ArrayBufferView | ArrayBuffer);
  }
  function compile(bytes: ArrayBufferView | ArrayBuffer): Promise<Module>;
}
