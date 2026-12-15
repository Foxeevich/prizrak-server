#!/bin/zsh
# Экспорт релизного ключа Призрака для «Подписания приложений Google Play».
#
# Зачем: если дать Google создать СВОЙ ключ, версия из Play и версия с prizrak.im окажутся
# подписаны разными ключами — Android сочтёт их разными приложениями (обновление между
# каналами не встанет, автоапдейтер на Play-версии работать не сможет). Поэтому в Play
# загружается НАШ ключ (app/prizrak-release.keystore, alias prizrak, SHA-256 33:F2:30:44:…).
#
# Ключ наружу НЕ уходит в открытом виде: pepk шифрует его открытым ключом Google прямо здесь,
# на этой машине. В Play уезжает только шифртекст (output.zip).
#
# Что нужно скачать со страницы Play Console («Подписание приложений» → «Экспортировать и
# загрузить ключ из хранилища Java»): сам pepk.jar и файл открытого ключа шифрования
# (encryption_public_key.pem). Если вместо файла показан длинный HEX — передайте его третьим
# аргументом, скрипт разберётся сам.
#
# Запуск:
#   ./scripts/pepk-export.sh ~/Downloads/pepk.jar ~/Downloads/encryption_public_key.pem
#   ./scripts/pepk-export.sh ~/Downloads/pepk.jar --hex eb10fe8f7c7c9df715…
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
AND="$ROOT/packages/mobile/android"
PEPK="${1:?укажите путь к pepk.jar со страницы Play Console}"
KEYARG="${2:?укажите encryption_public_key.pem (или --hex <ключ>)}"

[ -f "$PEPK" ] || { echo "❌ не найден pepk.jar: $PEPK"; exit 1; }
[ -f "$AND/app/prizrak-release.keystore" ] || { echo "❌ не найден keystore"; exit 1; }

# Пароли берём из gradle.properties — теми же, что и при сборке релиза. Никуда не печатаем.
prop() { grep "^$1=" "$AND/gradle.properties" | head -1 | cut -d= -f2- | tr -d '\r'; }
STOREPASS="$(prop PRIZRAK_STORE_PASSWORD)"
KEYPASS="$(prop PRIZRAK_KEY_PASSWORD)"
ALIAS="$(prop PRIZRAK_KEY_ALIAS)"
[ -n "$STOREPASS" ] && [ -n "$ALIAS" ] || { echo "❌ в gradle.properties нет PRIZRAK_* — нечем открыть хранилище"; exit 1; }

OUT="$ROOT/Android/play-signing-key.zip"
rm -f "$OUT"

if [ "$KEYARG" = "--hex" ]; then
  HEX="${3:?после --hex укажите ключ шифрования}"
  java -jar "$PEPK" \
    --keystore="$AND/app/prizrak-release.keystore" \
    --alias="$ALIAS" \
    --output="$OUT" \
    --include-cert \
    --encryptionkey="$HEX" \
    --keystore-pass="$STOREPASS" \
    --key-pass="$KEYPASS"
else
  [ -f "$KEYARG" ] || { echo "❌ не найден файл ключа шифрования: $KEYARG"; exit 1; }
  java -jar "$PEPK" \
    --keystore="$AND/app/prizrak-release.keystore" \
    --alias="$ALIAS" \
    --output="$OUT" \
    --include-cert \
    --rsa-aes-encryption \
    --encryption-key-path="$KEYARG" \
    --keystore-pass="$STOREPASS" \
    --key-pass="$KEYPASS"
fi

[ -s "$OUT" ] || { echo "❌ pepk ничего не создал"; exit 1; }
echo
echo "✅ Готово: $OUT  ($(du -h "$OUT" | cut -f1))"
echo "   Загрузите ЭТОТ файл в Play Console. Внутри — зашифрованный ключ, читать его может только Google."
echo
echo "Отпечаток ключа, который вы отдаёте (должен совпасть с тем, что Play покажет после загрузки):"
keytool -list -v -keystore "$AND/app/prizrak-release.keystore" -alias "$ALIAS" -storepass "$STOREPASS" 2>/dev/null | grep "SHA256:" | head -1
