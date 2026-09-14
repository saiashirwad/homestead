import { BunServices } from "@effect/platform-bun"
import { Layer } from "effect"
import { herdrSdkLayerFromOptions, type HerdrConfigOptions } from "@herdr/sdk"
import { herdrLayerWithoutDependencies } from "./herdr.ts"

/** One SDK graph, shared by Homestead operations and user-defined Herdr workflows. */
export const homesteadLayerFromOptions = (options: HerdrConfigOptions) =>
  Layer.mergeAll(
    BunServices.layer,
    herdrLayerWithoutDependencies.pipe(Layer.provideMerge(herdrSdkLayerFromOptions(options))),
  )

export const homesteadLayer = homesteadLayerFromOptions({})
