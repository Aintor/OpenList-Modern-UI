import { UploadOptions } from './types'
import { directUpload } from './direct'

export const dispatchUpload = async (options: UploadOptions): Promise<void> => {
  if (options.signal?.aborted) throw new Error('Upload canceled')

  // The backend selects OSS origin or ESA; file data never falls back to OpenList.
  await directUpload(options)
}
