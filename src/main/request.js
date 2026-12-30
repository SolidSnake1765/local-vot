// На короткие запросы к облаку, включая чтение ответа. Для передачи самого файла
// отдельно ограничиваем только простой соединения, чтобы не обрывать медленную загрузку.
export function requestSignal(signal, ms = 30_000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
